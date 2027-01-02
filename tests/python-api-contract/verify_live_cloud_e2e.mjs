#!/usr/bin/env node
/**
 * Live End-to-End Cloud Hydration & Push Verification
 *
 * Tests the full live stack:
 *   counterpunch-py -> website (https://localhost:8788) -> collab (http://localhost:8787)
 *   + JS Y.Doc verification of persisted Durable Object shards.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const WORKSPACE = path.resolve(ROOT, '..');
const PYTHON = path.join(WORKSPACE, '..', '.venv', 'bin', 'python');
const Y = require(path.join(ROOT, 'webapp', 'node_modules', 'yjs'));

const DOCSET_PATH = path.join(
    ROOT,
    'webapp',
    'tests',
    'fixtures',
    'legacy-rooms',
    'v0.4.4.documentset.json'
);
const D1_DIR = path.join(
    WORKSPACE,
    'website',
    '.wrangler',
    'state',
    'v3',
    'd1',
    'miniflare-D1DatabaseObject'
);

const WEBSITE_URL = 'https://localhost:8788';

function assert(cond, msg) {
    if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function findLocalD1Sqlite() {
    const files = fs
        .readdirSync(D1_DIR)
        .filter((f) => f.endsWith('.sqlite'))
        .map((f) => path.join(D1_DIR, f));
    for (const f of files) {
        try {
            const tables = execFileSync('sqlite3', [f, ".tables"], { encoding: 'utf8' });
            if (tables.includes('api_tokens') && tables.includes('font_assets')) {
                return f;
            }
        } catch {
            // ignore
        }
    }
    throw new Error(`Could not find local D1 sqlite with api_tokens + font_assets in ${D1_DIR}`);
}

function sha256Hex(raw) {
    return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function sqlExec(dbPath, sql) {
    execFileSync('sqlite3', [dbPath, sql], { stdio: 'inherit' });
}

const dbPath = findLocalD1Sqlite();
const runId = crypto.randomUUID().slice(0, 8);
const userId = `py-e2e-user-${runId}`;
const assetId = `py-e2e-asset-${runId}`;
const roToken = `cp_tok_e2e_ro_${crypto.randomBytes(16).toString('hex')}`;
const rwToken = `cp_tok_e2e_rw_${crypto.randomBytes(16).toString('hex')}`;
const now = Date.now();

console.log(`Using local D1: ${path.basename(dbPath)}, assetId=${assetId}`);

try {
    // 1. Seed temporary user, active cloud font asset, owner membership, and two API tokens
    sqlExec(
        dbPath,
        `
        INSERT INTO users (id, email, name, created_at, last_login, account_epoch)
        VALUES ('${userId}', 'py-e2e-${runId}@counterpunch.test', 'Py E2E', ${now}, ${now}, 0);

        INSERT INTO subscriptions (
            id, user_id, stripe_customer_id, stripe_subscription_id, country_code,
            product_id, status, billing_period, base_price_cents,
            current_period_start, current_period_end, created_at, updated_at
        ) VALUES (
            'sub-${runId}', '${userId}', 'cus_${runId}', 'sub_${runId}', 'DEU',
            'basic', 'active', 'monthly', 1500,
            ${now}, ${now + 30 * 86400 * 1000}, ${now}, ${now}
        );

        INSERT INTO font_assets (
            id, owner_user_id, name, lifecycle_state, access_epoch,
            current_room_version, babelfont_schema_version, yjs_doc_schema_version,
            glyph_count, load_mode, site, created_at, updated_at
        ) VALUES (
            '${assetId}', '${userId}', 'Legacy Room E2E', 'active', 0,
            0, 1, 6,
            3, 'eager', 'production', ${now}, ${now}
        );

        INSERT INTO font_asset_members (asset_id, user_id, role, created_at, updated_at)
        VALUES ('${assetId}', '${userId}', 'owner', ${now}, ${now});

        INSERT INTO api_tokens (id, user_id, name, token_prefix, token_hash, scopes, created_at)
        VALUES (
            'tok-ro-${runId}', '${userId}', 'E2E RO', '${roToken.slice(0, 14)}',
            '${sha256Hex(roToken)}', '["cloud:read"]', ${now}
        );

        INSERT INTO api_tokens (id, user_id, name, token_prefix, token_hash, scopes, created_at)
        VALUES (
            'tok-rw-${runId}', '${userId}', 'E2E RW', '${rwToken.slice(0, 14)}',
            '${sha256Hex(rwToken)}', '["cloud:read","cloud:write"]', ${now}
        );
        `
    );

    // 2. Acquire a real room token from website using the RW API token
    const rtResp = await fetch(`${WEBSITE_URL}/api/cloud/assets/${assetId}/room-token`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${rwToken}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ roomLayout: 2 })
    });
    assert(rtResp.ok, `room-token failed (${rtResp.status}): ${await rtResp.clone().text()}`);
    const rtData = await rtResp.json();
    assert(rtData.token && rtData.roomUrl, `Missing token/roomUrl in ${JSON.stringify(rtData)}`);
    console.log(`Step 1: Acquired live room token from website -> ${rtData.roomUrl}`);

    // 3. Seed live collab Durable Object shards from v0.4.4.documentset.json
    //    (adding glyphCatalog to font-core so Font.open_cloud discovers every glyph shard dynamically)
    const docset = JSON.parse(fs.readFileSync(DOCSET_PATH, 'utf8'));
    const coreDoc = new Y.Doc({ gc: false });
    const glyphShards = [];
    let aShardId = null;

    for (const entry of docset.documents) {
        const raw = new Uint8Array(Buffer.from(entry.bytes, 'base64'));
        if (entry.documentId === 'font-core') {
            Y.applyUpdate(coreDoc, raw);
        } else if (entry.documentId.startsWith('glyph:')) {
            const gdoc = new Y.Doc({ gc: false });
            Y.applyUpdate(gdoc, raw);
            const gname = gdoc.getMap('glyph').get('name');
            const gid = entry.documentId.slice('glyph:'.length);
            if (gname === 'A') aShardId = entry.documentId;
            glyphShards.push({ shardId: entry.documentId, gid, gname, raw });
        }
    }

    // Add glyphCatalog to font-core so dynamic discovery finds all 3 glyphs
    coreDoc.transact(() => {
        const fontMap = coreDoc.getMap('font');
        const cat = new Y.Map();
        for (const gs of glyphShards) {
            const entry = new Y.Map();
            entry.set('name', gs.gname);
            cat.set(gs.gid, entry);
        }
        fontMap.set('glyphCatalog', cat);
    });
    const coreSeedBytes = Y.encodeStateAsUpdate(coreDoc);

    async function seedShard(shardId, bytes) {
        const shardPath = shardId.replace(/:/g, '/');
        const res = await fetch(`${rtData.roomUrl}/shards/${shardPath}/state`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${rtData.token}`,
                'Content-Type': 'application/octet-stream',
                'X-Glyph-Count': String(glyphShards.length),
                Connection: 'close'
            },
            body: bytes
        });
        assert(res.ok, `Seeding shard ${shardId} failed (${res.status}): ${await res.text()}`);
    }

    await seedShard('font-core', coreSeedBytes);
    for (const gs of glyphShards) {
        await seedShard(gs.shardId, gs.raw);
    }
    console.log(`Step 2: Seeded live collab room (${1 + glyphShards.length} shards) on http://localhost:8787.`);

    // 4. Run live Python E2E: RO token enforcement + RW edit & push + long-lived pull()
    const pyE2e = `
import os, sys
from counterpunch import Font

asset_id, api_url, ro_token, rw_token = sys.argv[1:5]

# A. Read-only API token: hydration succeeds, push MUST fail with PermissionError (403 from collab DO)
with Font.open_cloud(asset_id, token=ro_token, api_url=api_url, read_only=False) as ro_font:
    assert ro_font.names.family_name.dflt == "Legacy Room"
    assert sorted(g.name for g in ro_font.glyphs) == ["A", "B", "space"]
    ro_a = ro_font.findGlyph("A").findDrawingByStationId("m-thin")
    assert ro_a.width == 600
    ro_a.width = 999
    try:
        ro_font.push()
        raise AssertionError("Expected PermissionError when pushing with cloud:read-only API token")
    except PermissionError:
        pass

# B. Open two live RW/RO clients simultaneously to test push() + long-lived pull()
client1 = Font.open_cloud(asset_id, token=rw_token, api_url=api_url, read_only=False)
client2 = Font.open_cloud(asset_id, token=ro_token, api_url=api_url, read_only=True)

# Hold long-lived Python handle references on client2 BEFORE client1 pushes
c2_a_draw = client2.findGlyph("A").findDrawingByStationId("m-thin")
assert c2_a_draw.width == 600

# Client 1 edits A (width, node 1, new anchor) and pushes live to collab
c1_a_draw = client1.findGlyph("A").findDrawingByStationId("m-thin")
c1_a_draw.width = 635
c1_a_draw.shapes[0].asPath().nodes[1].x = 635
c1_a_draw.shapes[0].asPath().nodes[1].y = 15
c1_a_draw.addAnchor(315, 0, "bottom")

res = client1.push()
assert len(res["pushed_shards"]) == 1 and res["pushed_shards"][0].startswith("glyph:")

# Client 2 calls pull() — long-lived c2_a_draw handle immediately sees all pushed edits!
client2.pull()
assert c2_a_draw.width == 635, f"Expected pulled width 635, got {c2_a_draw.width}"
p0 = c2_a_draw.shapes[0].asPath()
assert (p0.nodes[1].x, p0.nodes[1].y) == (635.0, 15.0)
assert any(a.name == "bottom" and a.x == 315.0 and a.y == 0.0 for a in c2_a_draw.anchors)

# Second live push from client1 -> pull on client2 proves incremental sequencing works across pushes
c1_a_draw.width = 670
client1.push()
client2.pull()
assert c2_a_draw.width == 670

client1.close()
client2.close()
print("PY_E2E_OK")
`;

    const pyRes = execFileSync(PYTHON, ['-c', pyE2e, assetId, WEBSITE_URL, roToken, rwToken], {
        encoding: 'utf8',
        env: { ...process.env, COUNTERPUNCH_INSECURE_TLS: '1' }
    }).trim();
    assert(pyRes === 'PY_E2E_OK', `Unexpected Python E2E output: ${pyRes}`);
    console.log('Step 3: Live Python open_cloud() + RO 403 enforcement + push() + long-lived pull() passed.');

    // 5. Fetch A's shard directly from live collab pack endpoint and verify in JS Y.Doc!
    const packRes = await fetch(`${rtData.roomUrl}/pack`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${rtData.token}`,
            'Content-Type': 'application/json',
            Connection: 'close'
        },
        body: JSON.stringify({ ids: [aShardId] })
    });
    assert(packRes.ok, `Pack fetch failed (${packRes.status})`);
    const packBuf = Buffer.from(await packRes.arrayBuffer());
    assert(packBuf.subarray(0, 4).toString('ascii') === 'CPK1', 'Invalid CPK1 magic');
    let offset = 4;
    let liveABytes = null;
    while (offset + 8 <= packBuf.length) {
        const ftype = packBuf.readUInt8(offset);
        const flags = packBuf.readUInt8(offset + 1);
        const idLen = packBuf.readUInt16BE(offset + 2);
        const payloadLen = packBuf.readUInt32BE(offset + 4);
        offset += 8;
        const sid = packBuf.subarray(offset, offset + idLen).toString('utf8');
        offset += idLen + 32;
        const payload = packBuf.subarray(offset, offset + payloadLen);
        offset += payloadLen;
        if (ftype === 1 && !(flags & 1) && sid === aShardId) {
            liveABytes = new Uint8Array(payload);
        }
    }
    assert(liveABytes && liveABytes.byteLength > 0, 'Missing A shard bytes from live collab pack');

    const jsLiveA = new Y.Doc({ gc: false });
    Y.applyUpdate(jsLiveA, liveABytes);
    const liveAThin = jsLiveA.getMap('glyph').get('layers').get('m-thin');
    assert(liveAThin.get('width') === 670, `Expected live DO width 670, got ${liveAThin.get('width')}`);
    const topo = JSON.parse(liveAThin.get('geometryTopology'));
    const pos1 = liveAThin.get('nodePositionsById').get(topo.shapes[0].n[1]);
    assert(pos1 === '635 15', `Expected live DO node1 "635 15", got ${JSON.stringify(pos1)}`);
    const ancById = liveAThin.get('anchorsById').toJSON();
    const bottom = Object.values(ancById).find((a) => a.name === 'bottom');
    assert(bottom && bottom.x === 315 && bottom.y === 0, `Missing bottom anchor in live DO: ${JSON.stringify(ancById)}`);

    console.log('Step 4: Live collab Durable Object verified in JS Y.Doc (width=670, node1="635 15", anchor bottom=(315,0)).');
    console.log('ALL LIVE CLOUD E2E HYDRATION & PUSH CHECKS PASSED.');
} finally {
    // Clean up temporary D1 test rows
    try {
        sqlExec(
            dbPath,
            `
            DELETE FROM font_glyph_reservations WHERE asset_id = '${assetId}';
            DELETE FROM font_shard_attestations WHERE asset_id = '${assetId}';
            DELETE FROM api_tokens WHERE user_id = '${userId}';
            DELETE FROM font_asset_members WHERE asset_id = '${assetId}';
            DELETE FROM font_assets WHERE id = '${assetId}';
            DELETE FROM subscriptions WHERE user_id = '${userId}';
            DELETE FROM users WHERE id = '${userId}';
            `
        );
    } catch (e) {
        console.warn('Cleanup warning:', e.message);
    }
}
