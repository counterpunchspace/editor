#!/usr/bin/env node
/**
 * 100% Compliance Verification: Counterpunch Cloud Hydration + Bidirectional yrs <-> Y.js Interop
 *
 * Proves:
 *  1. Deep field-by-field hydration parity of `v0.4.4.documentset.json` in `counterpunch-py`
 *     against the ground-truth `font.babelfont.json`.
 *  2. Python edits -> `export_cloud_updates()` (incremental yrs v1 diffs) -> applied into real
 *     JS `Y.Doc` instances (`Y.applyUpdate`) -> verified 100% schema-compliant (`geometryTopology`,
 *     `nodePositionsById`, `anchorsById`/`anchorOrder`, legacy shape-less drawings, `font-core` kerning).
 *  3. JS `Y.Doc` edits -> `Y.encodeStateAsUpdate` -> `font.apply_cloud_updates()` into a long-lived
 *     Python `Font` instance -> pre-existing Python `Drawing`/`Node` handle references immediately
 *     see the merged cloud edits without losing unpushed local edits.
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const WORKSPACE = path.resolve(ROOT, '..');
const PYTHON = path.join(WORKSPACE, '..', '.venv', 'bin', 'python');
const Y = require(path.join(ROOT, 'webapp', 'node_modules', 'yjs'));

const FIXTURE_DIR = path.join(ROOT, 'webapp', 'tests', 'fixtures', 'legacy-rooms');
const DOCSET_PATH = path.join(FIXTURE_DIR, 'v0.4.4.documentset.json');
const SOURCE_JSON_PATH = path.join(FIXTURE_DIR, 'font.babelfont.json');

const docset = JSON.parse(fs.readFileSync(DOCSET_PATH, 'utf8'));
const sourceFont = JSON.parse(fs.readFileSync(SOURCE_JSON_PATH, 'utf8'));

function assert(cond, msg) {
    if (!cond) {
        throw new Error(`ASSERTION FAILED: ${msg}`);
    }
}

// ── Step 1 & 2: Deep hydration check + Python edits -> yrs incremental updates ──

const pyScript = `
import base64, json, sys
import counterpunch
from counterpunch import Font

docset = json.loads(open(sys.argv[1], "r", encoding="utf-8").read())
source = json.loads(open(sys.argv[2], "r", encoding="utf-8").read())
docs = [(d["documentId"], base64.b64decode(d["bytes"])) for d in docset["documents"]]

font = Font.from_cloud_snapshot(docs, read_only=False)

# 1. Deep field-by-field hydration parity against font.babelfont.json
assert font.upm == source["upm"], f"upm mismatch: {font.upm}"
assert font.names.family_name.dflt == source["names"]["family_name"]["dflt"]
assert len(font.axes) == len(source["axes"])
assert font.axes[0].tag == "wght" and font.axes[0].min == 100 and font.axes[0].max == 900
assert [s.id for s in font.stations] == ["m-thin", "m-black"]
for s_src in source["masters"]:
    st = font.findStation(s_src["id"])
    assert st is not None
    assert st.metrics["Ascender"] == s_src["metrics"]["Ascender"]
    assert st.metrics["Descender"] == s_src["metrics"]["Descender"]
    assert st.metrics["CapHeight"] == s_src["metrics"]["CapHeight"]
    assert st.metrics["XHeight"] == s_src["metrics"]["XHeight"]

assert [g.name for g in font.glyphs] == ["A", "space", "B"]
assert list(font.findGlyph("A").codepoints) == [65]
assert list(font.findGlyph("space").codepoints) == [32]
assert list(font.findGlyph("B").codepoints) == [66]

a_thin = font.findGlyph("A").findDrawingByStationId("m-thin")
assert a_thin.width == 600
assert len(a_thin.shapes) == 1
p0 = a_thin.shapes[0].asPath()
assert p0.closed is True
assert [(n.x, n.y, n.nodetype) for n in p0.nodes] == [
    (0.0, 0.0, "Line"),
    (600.0, 0.0, "Line"),
    (300.0, 700.0, "Line"),
]
assert len(a_thin.anchors) == 1
assert (a_thin.anchors[0].name, a_thin.anchors[0].x, a_thin.anchors[0].y) == ("top", 300.0, 700.0)

space_thin = font.findGlyph("space").findDrawingByStationId("m-thin")
assert space_thin.width == 220 and len(space_thin.shapes) == 0
space_free = font.findGlyph("space").findDrawingById("space-free")
assert space_free is not None and space_free.width == 240 and space_free.location.get("wght") == 500

b_thin = font.findGlyph("B").findDrawingByStationId("m-thin")
assert b_thin.width == 560 and b_thin.background_drawing_id == "B-thin-bg"
b_bg = font.findGlyph("B").findDrawingById("B-thin-bg")
assert b_bg is not None and b_bg.is_background is True

# 2. Mutate font in Python: node position, width, new anchor, legacy shape-less drawing, kerning
a_thin.shapes[0].asPath().nodes[1].x = 640
a_thin.shapes[0].asPath().nodes[1].y = 20
a_thin.width = 640
a_thin.addAnchor(320, 0, "bottom")
space_thin.width = 250
font.findStation("m-thin").kerning["A:B"] = -45

updates = font.export_cloud_updates()
font.commit_cloud_push()

# Emit encoded yrs updates for JS Y.Doc verification
out = {
    "updates": [
        {"documentId": sid, "bytes": base64.b64encode(raw).decode("ascii")}
        for sid, raw in updates
    ]
}
print(json.dumps(out))
`;

const pyOut = JSON.parse(
    execFileSync(PYTHON, ['-c', pyScript, DOCSET_PATH, SOURCE_JSON_PATH], {
        encoding: 'utf8'
    })
);

console.log(`Step 1: Deep hydration parity passed; Python exported ${pyOut.updates.length} incremental yrs updates.`);
assert(pyOut.updates.length >= 3, `Expected >= 3 shard updates (A, space, font-core), got ${pyOut.updates.length}`);

// Hydrate real JS Y.Docs from v0.4.4.documentset.json and apply Python's yrs diffs!
const jsDocs = new Map();
const shardByGlyphName = new Map();
for (const entry of docset.documents) {
    const yd = new Y.Doc({ gc: false });
    Y.applyUpdate(yd, new Uint8Array(Buffer.from(entry.bytes, 'base64')));
    jsDocs.set(entry.documentId, yd);
    if (entry.documentId.startsWith('glyph:')) {
        shardByGlyphName.set(yd.getMap('glyph').get('name'), entry.documentId);
    }
}

for (const upd of pyOut.updates) {
    const yd = jsDocs.get(upd.documentId);
    assert(yd, `JS doc missing for shard ${upd.documentId}`);
    Y.applyUpdate(yd, new Uint8Array(Buffer.from(upd.bytes, 'base64')));
}

// Verify JS Y.Doc decoded state for A, space, and font-core
const docA = jsDocs.get(shardByGlyphName.get('A'));
const aThinMap = docA.getMap('glyph').get('layers').get('m-thin');
assert(aThinMap.get('width') === 640, `Expected A m-thin width 640 in JS Y.Doc, got ${aThinMap.get('width')}`);
const topoA = JSON.parse(aThinMap.get('geometryTopology'));
assert(topoA.v === 1 && topoA.shapes.length === 1 && topoA.shapes[0].k === 'P', 'A geometryTopology invalid');
const node1Id = topoA.shapes[0].n[1];
const pos1 = aThinMap.get('nodePositionsById').get(node1Id);
assert(pos1 === '640 20', `Expected packed node 1 position "640 20" in JS Y.Doc, got ${JSON.stringify(pos1)}`);
const ancOrder = aThinMap.get('anchorOrder').toArray();
assert(ancOrder.length === 2, `Expected 2 anchors in anchorOrder, got ${ancOrder.length}`);
const ancById = aThinMap.get('anchorsById').toJSON();
const ancNames = ancOrder.map((id) => ancById[id].name);
assert(ancNames.includes('top') && ancNames.includes('bottom'), `Expected top & bottom anchors, got ${ancNames}`);
const bottomAnc = Object.values(ancById).find((a) => a.name === 'bottom');
assert(bottomAnc.x === 320 && bottomAnc.y === 0, `Expected bottom anchor (320, 0), got ${JSON.stringify(bottomAnc)}`);

const docSpace = jsDocs.get(shardByGlyphName.get('space'));
const spaceThinMap = docSpace.getMap('glyph').get('layers').get('m-thin');
assert(spaceThinMap.get('width') === 250, `Expected space m-thin width 250 in JS Y.Doc, got ${spaceThinMap.get('width')}`);

const docCore = jsDocs.get('font-core');
const mastersJson = docCore.getMap('font').toJSON().masters;
const mThin = mastersJson.find((m) => m.id === 'm-thin');
assert(mThin.kerning['A:B'] === -45, `Expected kerning A:B = -45 in JS font-core, got ${JSON.stringify(mThin.kerning)}`);

console.log('Step 2: JS Y.Doc verified 100% of Python yrs incremental updates (geometry, anchors, width, kerning).');

// ── Step 3: JS Y.Doc edit -> Python long-lived handle CRDT merge ──────────────

const docBId = shardByGlyphName.get('B');
const docB = jsDocs.get(docBId);
const beforeSvB = Y.encodeStateVector(docB);
docB.transact(() => {
    const bThinMap = docB.getMap('glyph').get('layers').get('m-thin');
    bThinMap.set('width', 595);
    const topoB = JSON.parse(bThinMap.get('geometryTopology'));
    const bNode1Id = topoB.shapes[0].n[1];
    bThinMap.get('nodePositionsById').set(bNode1Id, '535 10');
});
const jsDiffB = Y.encodeStateAsUpdate(docB, beforeSvB);

const pyMergeScript = `
import base64, json, sys
from counterpunch import Font

docset = json.loads(open(sys.argv[1], "r", encoding="utf-8").read())
docs = [(d["documentId"], base64.b64decode(d["bytes"])) for d in docset["documents"]]
b_shard_id = sys.argv[2]
js_diff_b = base64.b64decode(sys.argv[3])

font = Font.from_cloud_snapshot(docs, read_only=False)

# Hold long-lived Python handle references BEFORE remote update arrives
b_glyph = font.findGlyph("B")
b_thin = b_glyph.findDrawingByStationId("m-thin")
assert b_thin.width == 560

# Also make an unpushed local edit on A
a_thin = font.findGlyph("A").findDrawingByStationId("m-thin")
a_thin.width = 615

# Apply remote JS Yjs diff for B
font.apply_cloud_updates([(b_shard_id, js_diff_b)])

# Long-lived handle immediately reflects remote JS edit, AND local A edit is preserved!
assert b_thin.width == 595, f"Expected live b_thin.width == 595, got {b_thin.width}"
p0 = b_thin.shapes[0].asPath()
assert (p0.nodes[1].x, p0.nodes[1].y) == (535.0, 10.0), f"Expected (535, 10), got {(p0.nodes[1].x, p0.nodes[1].y)}"
assert a_thin.width == 615, f"Expected local unpushed a_thin.width == 615 preserved, got {a_thin.width}"
print("OK")
`;

const mergeOut = execFileSync(
    PYTHON,
    ['-c', pyMergeScript, DOCSET_PATH, docBId, Buffer.from(jsDiffB).toString('base64')],
    { encoding: 'utf8' }
).trim();
assert(mergeOut === 'OK', `Unexpected merge output: ${mergeOut}`);
console.log('Step 3: JS Y.Doc -> Python long-lived handle CRDT merge passed (preserving unpushed local edits).');
console.log('ALL CLOUD YRS <-> Y.JS INTEROP CHECKS PASSED.');
