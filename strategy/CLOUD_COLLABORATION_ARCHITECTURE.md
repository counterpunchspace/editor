# Cloud Collaboration Architecture

## Status

**v1 is in the editor.** Cloud UI is on (`CLOUD_PLUGIN_UI_ENABLED`). The editor
uses a document set (`font-core`, `font-deps`, `glyph:<id>`), not one whole-font
Y.Doc. Outlines are not dual-written into core.

Supersedes one-room whole-font Y.Doc, R2-via-WebSocket bootstrap, and drafts
that kept full dependency edges in always-resident `font-core`. One DO per
whole font still hits isolate memory (~128 MB); rooms stay per-shard.
How many people can sit in one font is still **32** on `font-core`, not
32 × glyph count (see Live scaling limitations).

The Memory-efficient collab plan
(`.cursor/plans/memory-efficient_collab_92167e9b.plan.md`) is the work order
for nested writes, deps projection, opaque rooms, and capacity benches.
**This file is the normative architecture.** Where the two disagree, follow
this file (capacity numbers and dirty caps come from checked-in benches, not
the plan’s 8 MB placeholder).

**Landed in the client (this cut)**

- `PatchSyncEngine` routes glyph paths to glyph docs; core holds the
  catalog, not outlines.
- Nested JSON is leaf-granular on get and set (symmetric-diff into Y.Maps;
  no whole-subtree `toYType` on dict assign). Outlines use atomic
  `geometryTopology` + packed `nodePositionsById` (see
  `developer-docs/(removed: YDOC_SHAPE_IDENTITY_MIGRATION.md)`).
- Persistent WebSockets: `font-core` + the current glyph subset only.
- Passive glyphs catch up over HTTP `GET /shards/:path/live` → DO
  `/internal/live-state` (live vector, not stale R2). Access-epoch 403;
  `Cache-Control: no-store`. Four concurrent reads; retry until the glyph
  `sync.revision` stamp matches (or 401/403).
- Commit/undo/redo: stamp glyph `sync.revision` in the same outline
  transaction; the glyph write's envelope carries the same token
  (`glyphRevision`). Once the write is durable, the glyph room tells the
  `font-core` room, which keeps the newest token per glyph (its glyph
  revision feed) and pushes it to every socket. Catch-up is a document
  checkpoint (`applyDocumentCatchUp`), not history replay. The first feed
  page after opening is a snapshot: the window catches up the glyphs it holds
  or edits whose stamp differs.
- One commit's tokens are consecutive and name the commit's clock range
  (`<windowId>:<clock>/<first>-<last>`; a single-glyph commit has no range).
  Each glyph room reports on its own, so a composite's token can reach a
  window before its base glyph's. The window holds a token until the feed has
  brought every token of its commit, or for 10 s
  (`GLYPH_REVISION_COMMIT_HOLD_MS`). Otherwise it would fetch the composite,
  recompose it from the old base, and its next edit would write that old
  width back over the sender's.
- Linked windows: document-scoped BroadcastChannel; main is the cloud hub;
  inbound MetadataFree glyph packets use catch-up; linked worker seed uses
  `seedWorkerDocumentSet` (`state`, not raw `bytes`).
- `font-deps` is its own Y.Doc: UUID-keyed per-edge CRDT, no stored reverse
  graph, repaired from converged glyph shards.

**Still later:** full opaque-byte FontRoomDO (no Yjs in the room isolate),
CJK working-set hydrate, Fly full-font builder, fat compactor, denser cmap.
Worker-class `compactor` on sharded R2 keys is in v1.

**v1 vs later**

| In v1 | Later |
| --- | --- |
| Per-shard DOs, HTTP seed/hydrate, external Worker compaction | Fat-process compactor for oversized shards |
| Hydrate policy `all` (Basic quotas from `getPricingProducts()`) | CJK working-set hydrate + layout-closure UX |
| Owner quotas, 5 MiB per Y.Doc, plugin catalog/deps | Fly/session full-font builder |
| Document-scoped BC `documentId`; linked worker `seedWorkerDocumentSet` | CJK-style selective linked bootstrap |
| compactor as-is (room id + R2 shard keys) | Legacy whole-font room migration |

## Goals

- One architecture for small fonts (&lt;10k glyphs) and extremely large fonts
  (CJK, 100k+ glyphs). Policy differs; code paths do not fork.
- Keep Cloudflare Durable Objects for cheap, low-latency live exchange.
- Move bulk seed and hydrate traffic to HTTP + R2.
- Never require a DO to hold, hydrate, or compact a full font (or a full
  glyph set) in memory.
- Support migrating a font from “small” to “large” without a second product
  mode.

## Reference fonts (later evaluation)

Use these as stress cases when sizing catalog/deps budgets and hydrate UX:

- [Plangothic Project](https://github.com/Fitzgerald-Porthmouth-Koenigsegg/Plangothic_Project)
- [Source Han Sans](https://github.com/adobe-fonts/source-han-sans)

## Decision summary

| Concern | Decision |
| --- | --- |
| Document shape | One Yjs shard per `font-core`, `font-deps`, and `glyph:<glyphId>` |
| Outline CRDT | Atomic `geometryTopology` + `nodePositionsById` packed XY; no nested `shapes[i].nodes` |
| Nested font JSON | Leaf-path records; dict setters symmetric-diff Y.Maps (set and delete) |
| DO identity | One DO room per shard; never one DO for the whole font |
| Bulk transfer | HTTP streams to/from R2 (packs = multi-shard responses) |
| Live transfer | WebSocket to a small set of shard DOs |
| Live session size | 32 authenticated peers on `font-core` (glyph DOs do not multiply this) |
| Isolate RAM | 128 MB Worker cap; live rooms use shard/packet/tail gates, not a 128 MB working set |
| DO memory | Zero-hydration target: auth, ordered durable tail, fan-out, metadata only; no long-lived `Y.Doc` |
| Compaction | External to the room DO; Worker-class for shards, fat host if over recoverability; never in-room encode |
| Discovery | Lean identity catalog in core (incl. cmap) + separate deps index |
| Deps encoding | `edges: Y.Map<sourceUUID, Y.Map<targetUUID, kind>>` + `sourceRevision`; invert reverse in memory |
| Closure (compile) | `close_layout(seeds)` then forward deps; no reverse set |
| Closure (UI sparse hydrate) | Live `font-deps` first; FEA alts of **seeds only**; reverse\* component/`both` from seeds+alts; forward\* **strict component** into working; metrics/`both` stems **hidden**; never GSUB-close the reverse set; one plan, one glyph fetch |
| Linked windows | Main window is sole cloud hub; BC is multi-doc; linked windows share main’s resident shards |
| Small vs large | Same machinery; default hydrate policy is `all` vs working-set |
| Full-font compile | Session-scoped Fly Machine (8–16 GB); core dirty + HTTP glyph catch-up (not v1) |
| Quotas | Website is source of truth; **asset owner** subscription; plugin **and** collab enforce |
| Basic plan | Quotas on `getPricingProducts().basic` (`null` = unlimited) |
| Client shard ceiling | 5 MiB encoded per Y.Doc (`MAX_SHARD_BYTES` = 5 242 880); warn at 75%; seed/save/commit block at cap |
| Live Yjs packet | **256 KiB** (`MAX_YJS_PACKET_BYTES`); fail-closed at send (`settings.ts` / `evaluateCollabSubmit`) |
| Dirty tail / compact trigger | Soft **256 KiB** or **64** rows; hard **262 893** B (~257 KiB leftover); then `tail_full`, compact still runs |
| Compaction host | `compactor` Worker-class; recoverable matches the shard ceiling; fold/txn = packet |
| Catalog / deps | Built in CloudPlugin (`prepareToSeed` / `prepareToSave`); live incremental updates |
| Plugin-owned data | Namespaced; stripped on Save As to another plugin (`stripOwnedFontData`) |
| Collab → website | Service-token internal limits API on seed and catalog growth |

## Why one architecture

A Latin font under this design is already sharded. Opening it uses hydrate
policy `all` (one or few packs covering every catalog id). A CJK font uses the
same shards, packs, DOs, and residency model, but seeds a range, text run, or
active glyph and expands a dependency closure first.

Growing past a browser budget does not flip product modes. It only changes
hydrate selectivity and when full builds must run server-side.

## Entitlements (normative)

Website D1 is the **only** source of truth for cloud quotas. The subscription
that counts is the **asset owner’s**, never the accessing collaborator’s.
Client-only checks are not sufficient: the CloudPlugin **and** the collab
Worker/DO must both enforce.

| API | Whose subscription | When |
| --- | --- | --- |
| `GET /api/cloud/eligibility` | Logged-in caller | “Can I host / first Save As?” |
| `GET /api/cloud/assets/:id/limits` | Asset owner | Open cloud font, Save, `canAddGlyphs` |
| `POST /api/cloud/assets/:id/glyph-count` | Owner or editor | Persist `font_assets.glyph_count`, capped by glyph reservations |
| `POST /api/cloud/assets/:id/glyph-orphans` | Owner or editor | Mark deleted glyph ids, clear them on undo, reconcile with the live list |
| `POST /api/cloud/assets/:id/layout-rooms` | Owner | Report the room layout's catalog and kerning rooms; rooms of earlier layouts are purged after the orphan window |
| `GET /api/internal/cloud/assets/:id/limits` | Asset owner (service token) | Collab seed / catalog insert |

**Basic** (and current no-membership cloud grant) reads `maxFontsOwned`,
`maxGlyphsPerFont`, and `maxInvitesPerAsset` from `getPricingProducts()`.
Convention: `null` means unlimited.

Glyph count is stored on `font_assets.glyph_count` and in core-shard manifest
metadata. Rooms must **not** hydrate glyph bodies to count glyphs.

## Client shard size gate

Encoded Yjs state per document, independently of the live packet:

- Shard ceiling: **5 242 880 bytes** (5 MiB, `MAX_SHARD_BYTES`) — checkpoint / seed / merged state
- Live packet: **262 144 bytes** (256 KiB, `MAX_YJS_PACKET_BYTES`) — one validator/compactor transaction
- Compact trigger: **262 144 bytes** or **64** dirty rows (`CHECKPOINT_DELTA_*`)
- Tail hard cap: **262 893 bytes** (`MAX_DIRTY_HARD_BYTES`) — leftover under last-OK compact × 0.7 minus a full shard
- Fold / validator txn / compact txn: **262 144 bytes**
- Spool: **524 288 bytes** (two max packets)
- Warning: **75%** of the shard (3 932 160 bytes)
- Applies to `font-core`, `font-deps`, and each `glyph:<id>`

Editor hard limits live in `webapp/js/settings.ts` (`APP_SETTINGS.CLOUD_COLLAB`) and are the fail-closed floor at live commit. Collab protocol constants must match. A plugin or Website `maxPacketBytes` cannot raise the packet cap.

Isolate last-OK on Cloudflare preview was ~7.87 MB compact / ~8.65 MB validate.
Last-OK × 0.7 is **5 505 773 bytes**; the product shard gate is a round **5 MiB** so
the validator and compactor keep headroom. Dense compact first-OOM was **~5.54 MB**,
so a 5 MiB checkpoint plus a 5 MiB edit is forbidden. Approaching 75% shows a Preferences
CRDT warning. At/over the caps:

- **Seed / Save:** `prepareToSave` encodes shards, alerts, and throws at `MAX_SHARD_BYTES`.
- **Live commit:** change-bridge measures packet bytes and an efficient shard
  estimate (cached encode + packet; full encode of that shard only if the
  estimate would reject), then `evaluateCollabSubmit` against **settings**
  (packet 256 KiB, shard 5 MiB) before `canSubmitCollabUpdate`. Reject rolls
  the Yjs transact back immediately, restores font JSON, and alerts. Local
  backends do not enforce this.

Collab `POST .../state` also rejects shard bodies ≥ `MAX_SHARD_BYTES`.
Room writes reject `packet_too_large` or `tail_full` before journal.

Do not encode every glyph on every edit. Cache last admitted encoded size per
shard and only `Y.encodeStateAsUpdate(doc)` the touched shard when the cheap
sum would cross the shard cap.

## Cloud plugin: catalog, hooks, owned data

The lean catalog and deps index are **built in the CloudPlugin**, not in the
room DO.

Hooks on `FilesystemPlugin` (Cloud overrides):

| Hook | Role |
| --- | --- |
| `prepareToSeed()` / `prepareToSave()` | Refresh catalog + deps from the live model **before** `canSave` / seed; Cloud also gates shard bytes |
| `canSave()` | Quota + per-shard size |
| `canAddGlyphs(n)` | Website limits (eligibility if no asset; **owner** limits if open cloud font) |
| `canSubmitCollabUpdate(requests)` | Sync live-commit admit: packet + shard bytes. Cloud rejects at settings envelope (256 KiB packet / 5 MiB shard); Memory/Disk allow |
| `notifyCollabSubmitRejected(decision)` | Visible alert; change-bridge already reverted the commit |
| `stripOwnedFontData(fontJson)` | Restore baseline JSON without this plugin’s catalog/deps |

Keep catalog/deps live on committed changes that affect identity or references
(glyph add/remove/reorder, rename, codepoints, component `reference`,
metrics/sidebearing keys). Incremental patches — not a full rebuild on every
outline edit.

Plugin data lives under a namespaced font field
(`format_specific['com.counterpunch.cloud']`). Save As to Memory/Disk/Glyphs
calls the **source** plugin’s `stripOwnedFontData` so foreign formats never
keep a cloud catalog. Another plugin may then install its own structure.

Editor cloud sessions use a **document set** of Y.Docs (`font-core`,
`font-deps`, `glyph:<id>`), not one merged font CRDT. `PatchSyncEngine` routes
glyph paths to glyph docs and font-wide fields to core. Live WebSockets: core
always + the subsetted glyphs. Other glyphs one-shot HTTP live catch-up
(retry until stamp matches).

## Shard model

```text
asset:<assetId>:font-core          font-wide data, glyphOrder, the room layout
asset:<assetId>:font-deps          compact dependency graph (see below)
asset:<assetId>:features           feature code (room layout 2)
asset:<assetId>:catalog:<n>        glyph catalog bucket (room layout 2)
asset:<assetId>:kerning:<n>        kerning pair bucket (room layout 2)
asset:<assetId>:glyph:<glyphId>    one glyph's editable CRDT state
```

### Room layout 2

The compactor decodes a whole room in a 128 MB isolate, and its memory grows
with the room's Yjs struct count (about 265 bytes each), not its byte size.
A font-core that held the catalog, every station’s kerning and the feature
code reached 17–77 MB on large Google Fonts sources and could not be
compacted. Room layout 2 moves those out:

- `features`: root map `features`, the same structure `font.features` had.
- `catalog:<n>`: root map `catalog`, glyphId → catalog entry. The
  codepoint → glyph index is derived in memory and no longer stored.
- `kerning:<n>`: root map `kerning`, key `<masterId>|<l|r>|<first>:<second>`
  → value, every station together, bucketed by FNV-1a of the first side.
- font-core keeps the rest and a root map `layout` =
  `{ version: 2, catalogBuckets, kerningBuckets }`.

Bucket counts are fixed per asset when it is seeded or upgraded, at about
2,000 glyphs and 20,000 pairs per bucket, so a font can double before a
bucket reaches its 4,000 / 40,000 budget. When the owner opens a font with a
bucket past its budget, the font is rebased: the catalog or kerning moves to
at least twice as many buckets. When the owner opens a font that would get
half its buckets or fewer if it were new (it lost at least half its glyphs
or pairs), the catalog or kerning moves to that smaller count; the two
thresholds never undo each other. Every rebase takes fresh room ids past
every id the font has used (`catalogBase` / `kerningBase` in the layout), so
a room of an earlier layout never becomes current again, and the owner seeds
the new rooms before font-core's layout points peers at them
(`rebasedRoomLayout` in `cloud-room-layout.ts`).

A rebase loses no edits. The owner copies the rooms only after loading all of
them, and records in font-core what the copy holds: `layoutMovedFrom` maps
each old room to `{at, snapshot}` (the base64 Yjs snapshot it copied), and
`layoutSeeds` maps each new room to `{at, client, clock}` (the items of the
copy). An edit that reaches an old room after the copy, while the new rooms
are being stored or from a window that has not switched yet, is carried over
(`forwardRetiredLayoutEdits` in `patch-sync-engine.ts`, helpers in
`cloud-room-move.ts`):

- Windows keep the old rooms live (retired) for ten minutes after the move:
  the owner from the copy on, collaborators from the switch on, once they
  have loaded the new rooms and the old ones.
- A key changed in an old room after the copy (an item or a deletion the
  snapshot does not know, found from item ids only, because compaction drops
  overwritten values) gets its current value written to its new room, but
  only while the new room still holds the copy for it, or the value last
  carried over (the room's `forwarded` map). A value edited in the new room
  since is newer, and stays. Several windows may carry the same edit; they
  write the same value.
- The window that made an edit carries it over itself when it switches, so
  an edit that never reached the old room's storage is kept too.
- For edits that reached an old room after the windows holding it closed,
  the owner joins and loads every room in `layoutMovedFrom` on each open and
  carries them over. A day after a move, the owner's open removes its
  entries; until then those rooms are reported as live.
- Old rooms never reach the font model or the compile worker; once a room
  is let go, its updates are ignored.

The owner reports the layout's catalog and kerning rooms, plus the old rooms
still in `layoutMovedFrom`, to the website on every open and after a rebase
(`POST /api/cloud/assets/:id/layout-rooms`).
Every other catalog or kerning room the asset stored (R2 folders, D1 rows,
the hub's registry) is marked `orphan-pending` like a deleted glyph's room,
and the hourly cron purges it after the same 24 hour window; a later report
that names a marked room again clears its mark. A report that does not name
at least one catalog and one kerning room is refused, so it can never mark
them all.

Live writes may be up to 1 MiB (`MAX_YJS_PACKET_BYTES`): every layout 2 room
compacts with a 1 MiB write in at most 24 MB of local heap and in the
staging compactor's 128 MB isolate.

Before a font is uploaded, every room is checked against what the cloud can
store and compact (5 MiB, 280,000 Yjs structs, `cloud-room-fit.ts`); a font
with a part that does not fit is refused with a message naming the part. The
upload encodes each document through a garbage-collected copy, so content
deleted locally (the keys layout 2 moved out of core) is not uploaded. Measured on 1,801 gfsources fonts, every layout 2 room stays under
2 MiB except two features rooms (Harmattan 3.4 MB, Sekuya 2.5 MB), and every
room compacts with a 1 MiB write in 16–24 MB of heap
(`webapp/tests/gfsources-room-budget.test.js`,
`collab/scripts/real-room-bench.mjs`).

The engine keeps the font JSON it always had: writes route by path
(`features…`, `glyphCatalog.<id>…`, `masters.<i>.kerning(_rtl).<pair>`) to
the rooms, and reads assemble them back (`cloud-room-layout.ts`). The worker
merges the features and kerning documents into the font it compiles; it does
not need the catalog.

New cloud fonts are seeded in layout 2. An owner who opens a font saved
before layout 2 upgrades it: the rooms get their contents first, then
font-core gets the layout and drops the moved keys, and open peers join the
new rooms. The website refuses a room token for a layout 2 font (it has a
`features` attestation) to an editor that does not send `roomLayout: 2`.

### Glyph identity

Glyph CRDT documents are keyed by an **immutable glyph id**, not by name.
Renames update the catalog; they do not move the shard.

### `font-core` (lean)

Always loaded for an editing session. Contains:

- True font-wide fields: UPM, names, axes, stations (without assuming huge
  kerning stays forever), instances, notes, features, etc.
- A **lean glyph catalog** for browse/search/order — not outline data.
- Enough encoding data to resolve characters → glyphs **without hydrating
  glyph shards** (see cmap below).

Catalog entry (illustrative):

```ts
type GlyphCatalogEntry = {
    glyphId: string;
    name: string;
    codepoints: number[]; // required projection; see cmap
    productionName?: string;
    latestGlyphRevision: string;
    exported?: boolean;
    deleted?: boolean;
};
```

#### Cmap / character → glyph mapping

Today, Unicode encodings live only on each glyph (`glyph.codepoints`) inside
the hydrated glyph list. After sharding, that is not available until the glyph
body is loaded — too late for text-run seeding.

`font-core` must therefore carry a cmap-like index derived from those
encodings, updated whenever a glyph’s codepoints change:

- At minimum: every catalog entry’s `codepoints` **and** a reverse lookup
  `codepoint → glyphId[]` stored beside the catalog (v1).
- Optional later: a denser dedicated cmap structure if per-entry lists plus
  scan are too slow for CJK text.

This is how “expand encoded characters into a seed set” works before any
outline hydrate: text → codepoints → catalog/cmap → glyph ids → full closure.

Authoritative per-glyph `codepoints` may still also exist on the glyph shard
for editing; core’s map is the denormalized discovery copy, same pattern as
deps.

**Do not** put full component/metrics dependency lists in always-resident core
by default. That would make core larger than “today’s JSON minus `.glyphs`”
by an O(n) tax that still stresses memory at CJK scale.

Also watch existing core-resident O(n) bombs already in babelfont JSON:

- `first_kern_groups` / `second_kern_groups` membership lists
- `features.classes` / feature code as monolithic AFDKO strings
- `masters[].kerning` (and RTL) pair maps
- `variation_sequences`

`glyphOrder` in the collab Y.Doc is already a `Y.Array` of names derived from
glyph array order. Prefer granular insert/delete of immutable ids; never treat
“replace entire order” as the logical edit.

### `font-deps` (compact dependency index)

Separate Y.Doc / DO / R2 checkpoint from always-on core. Glyph shards are
authoritative; deps is a **denormalized projection**. Do not embed `fontDeps`
in core `format_specific`. Do not persist glyph-order ranks or one packed LWW
adjacency blob (concurrent glyph create across DOs cannot share ranks).

Authoritative live format:

```text
deps.edges:          Y.Map<sourceGlyphUUID, Y.Map<targetGlyphUUID, edgeKind>>
deps.sourceRevision: Y.Map<sourceGlyphUUID, glyphRevisionToken>
edgeKind = component | metrics-key | both
```

- Immutable glyph UUIDs are the only durable identity. Omit empty source maps.
- **No reverse graph is stored.** Invert forward maps in memory when needed.
- Per-edge CRDT keys preserve concurrent add/delete. A repair pass from the
  converged glyph shard removes conservative stale extras.
- `sourceRevision` is equality-only. A loaded glyph whose deps revision
  differs is recomputed with a symmetric per-edge diff.
- Commit order: glyph shard durable first, deps edge diff second, core
  `glyphRevisions` last. Stale extras may temporarily over-hydrate; they must
  never omit a final prerequisite. Sparse hydrate verifies each newly loaded
  source against its deps revision, repairs, and repeats to a fixed point.
  `font-deps` catches up on remote revision change, not only reconnect.

Patch one catalog/cmap entry and one source edge map on identity/reference
edits. Do not rebuild every glyph Y.Doc from `initFromFontJson` on catalog
churn. Narrow `depsNeedUpdate` to component add/remove/`reference` and
metrics-key fields — not arbitrary drawings, nodes, or `format_specific`.

Component and metrics-key closure walks this index without opening glyph
Y.Docs. OpenType layout closure is a separate step (`close_layout`) and does
not live in `font-deps`.

### Glyph shards

Each `glyph:<glyphId>` document holds that glyph’s editable state: drawings,
components, anchors, local metrics, and **normalized outlines**:

```text
glyph.formatVersion       2 (per-glyph format version; absent on legacy v1 glyphs)
layer.width               advance width scalar
layer.offset              horizontal drawing offset scalar (required when formatVersion >= 2)
layer.geometryTopology    one versioned atomic JSON string (path grammar)
layer.nodePositionsById   Y.Map<nodeUUID, packedXY>   // one scalar pair, not nested x/y
layer.shapeDataById       Y.Map<shapeUUID, non-topology shape data>
```

Left sidebearing edits, metrics-key cascades, and pure-horizontal whole-drawing
moves update `layer.offset` (and `layer.width` for LSB, plus the linked
background drawing’s `offset`) instead of rewriting every node, component, and
anchor. A node’s or anchor’s real x coordinate is its stored x plus
`layer.offset`. Legacy rooms without `glyph.formatVersion` read with implicit
`offset = 0` and upgrade lazily per glyph on the first write; protocol 7 rooms
refuse older protocol 6 clients while upgrading stored v6 rooms in place without
reseeding. On `formatVersion >= 2` glyphs, a missing or non-finite `offset`
fails closed like a missing `width`.

Coordinate drags write one packed position. Insert/delete, connect/split,
open/close, reverse, set-start, and node-type conversion replace the complete
topology value in one Yjs transaction (plus add/remove of affected map
entries). Concurrent structural ops therefore cannot interleave into malformed
contours. Unreferenced position entries are orphans; an idempotent repair
deletes them. Browser and Rust reconstruct ordinary `shapes` after a complete
transaction and must fail closed without replacing the last known-good
compiler cache. Details:
[developer-docs/(removed: YDOC_SHAPE_IDENTITY_MIGRATION.md)](../developer-docs/(removed: YDOC_SHAPE_IDENTITY_MIGRATION.md)).

Nested font JSON outside outlines (features, kerning, `format_specific`,
names, …) uses the same leaf-write funnel: getters record leaf paths;
setters symmetric-diff existing Y.Maps (set **and** delete). Do not
`toYType` a whole dict because a parent setter ran.

## Residency in the browser

Unloaded ≠ missing.

```ts
type GlyphResidency =
    | { state: 'loaded'; glyphId: string }
    | { state: 'loading'; glyphId: string }
    | { state: 'unloaded'; glyphId: string }
    | { state: 'failed'; glyphId: string; error: string };
```

Code that iterates `font.glyphs` must choose: loaded-only, catalog paging, or
server-side full-font job. Local compile assembles an ephemeral font from core
+ loaded glyphs only, after closure hydration.

## Transport split

```text
Editor ── HTTP binary (seed / hydrate packs) ──► Worker ── stream ──► R2
   │                                              │
   │                                              ▼
   └── WebSocket (live, small working set) ──► per-shard DO
                                                  │
                                                  ▼
                                           SQLite durable tail
                                                  │
                                    External compactor (per shard)
                                    Worker-class | fat if oversized
                                         (baseline promote)
```

### R2

Canonical baseline bytes per shard: core, deps index, each glyph checkpoint.
Immutable objects + manifest pointers. Temporary seed/candidate objects as
needed.

### Durable Object (per shard)

Keeps:

- Auth / access epoch
- Active baseline manifest metadata (keys, log ids, hashes) — not bodies
- Durable incremental tail after the baseline
- Connected peers and one-copy binary fan-out (log IDs on committed chunks)
- SQLite ingress spool (not in-memory chunk maps)

Must not:

- Import Yjs, hold a long-lived `Y.Doc`, or `arrayBuffer()` seed/baseline
  bodies
- Answer generic “diff my arbitrary state vector against a hydrated server doc”
- Run full-state compaction or any in-room `encodeStateAsUpdate` fallback
  (including first seed — seed is R2 PUT + `adopt-baseline` metadata only)
- Generate a server state vector

Websocket sync is **checkpoint-relative**. Clients send
`checkpointLogId` and `appliedLogId` (highest contiguous committed
log id applied). Server:

- If `appliedLogId < currentCheckpointLogId` → `rebaseline-required` (those
  rows were truncated into the newer checkpoint), unless the request's
  `checkpointSha256` is the current checkpoint's: the client loaded that very
  checkpoint (a font opened from the pack notes it per always-live room), so
  the room replays `id > currentCheckpointLogId` instead.
- A socket that had synced keeps its `appliedLogId` when it drops or its
  room token expires (every 15 minutes) and resumes from it without an R2
  bootstrap; only a socket without a cursor downloads the checkpoint. The
  reconnect barrier loads a layout room over HTTP only when its socket is not
  synced (a layout room's `/state` is its checkpoint alone).
- If `currentCheckpointLogId ≤ appliedLogId ≤ lastLogId` → replay
  `id > appliedLogId` page/frame-wise.
- Reject impossible future IDs; never silently clamp them.
- Cold `/live` pins checkpoint `L` and tail high-water `H`; if compaction
  advances past the client before WS join, rebaseline and retry.

A client may advance its baseline token after a promoted checkpoint `H` only
if its contiguous `appliedLogId ≥ H`. Never clear those IDs merely because
the socket closed.

### Compaction (room DO vs external)

Edit durability is always **R2 baseline + acked DO tail**, never “waiting for
compaction.” Compaction only rewrites a new baseline and CAS-promotes the
manifest so tails can shrink.

#### Room DO (never the compactor)

Keeps zero-hydration. For compaction it only:

- Tracks dirty-byte / dirty-row thresholds and schedules work
- Exports the durable tail after the current checkpoint log id
- CAS-promotes a candidate baseline the external host wrote to R2

It must not load checkpoint bodies into a `Y.Doc`, GC-encode full state, or
stack compaction peak on the live WebSocket isolate. There is **no** in-room
encode path for seed or first baseline.

#### Why “external” even when the host is still a Worker

Today’s `compactor` is a **separate Workers isolate**, not unlimited RAM.
It is the v1 **Worker-class per-shard host**: one request = one room’s R2
baseline + DO durable tail. After sharding, `roomId` is
`${assetId}:${shardId}` and R2 keys live under
`font-assets/{assetId}/shards/{shardId}/…`. The compact loop itself does not
need a rewrite — only identity/layout alignment. Externalization is still
the right room design because:

1. Compaction peak must not share the live room heap (fan-out, auth, tail
   append).
2. Zero-hydration DOs cannot compact without rehydrating — which defeats the
   shard memory model.
3. After sharding, recoverable size is per-shard (`checkpoint + dirty tail`),
   not whole-font. Glyph and lean-core shards fit a Worker; whole-font rooms
   do not.

Checked-in benches (plan §5) replace that probe: run
`node scripts/capacity-bench.mjs`, `node scripts/room-capacity-bench.mjs`, and
`node scripts/wrangler-oom-bench.mjs` in the collab repo. Node `heapUsed` is a
lower bound. Gates use last successful **128 MB workerd** compact+validate
minus ≥30% headroom, and **do not shrink** just because a smaller fixture
succeeded. Cloudflare preview isolates reported `Worker exceeded resource
limits`. Last successful compact was 7.87 MB; last successful validate 8.65 MB.
Last-OK × 0.7 = **5 505 773 bytes**. The product admission ceiling is a hard
**5 MiB (5 242 880)** (`HARD_ADMISSION_BYTES`) so Workers keep the rest as
headroom. The old 10 MB target is not raised (7.87 MB is below 10 MB / 0.7).
Leftover on a full shard is **262 893 bytes**; that is `MAX_DIRTY_HARD_BYTES`
and the live packet stays **256 KiB** so compact never applies checkpoint +
tail + one max edit in one session.

Worker recoverable compact is `MAX_COMPACTION_RECOVERABLE_BYTES` (5 242 880
bytes, same as the shard ceiling). Fold and each tail transaction are the
packet cap (262 144). Do not raise recoverable toward 100 MB.

#### Two external host classes

| Host | Role | Memory contract |
| --- | --- | --- |
| **Worker-class compactor** (current `compactor`) | Steady-state per-shard compact | `applyCheckpoint(S)` then tail txns ≤ 256 KiB; fold every 256 KiB; `S + dirty ≤ 5 MiB` encoded by room admission; never `S + T + P` |
| **Fat-process compactor** (same class as full-font builder VM / Containers) | Oversized shards, legacy whole-font migration, pathological cores | May hold multi‑100 MB Yjs GC peaks; not a DO or Worker isolate |

Flow (both hosts):

```text
Room DO alarm / threshold
  → export tail (no Y.Doc hydrate)
  → compactor: R2 baseline + tail → Y.Doc({gc:true}) → encode → R2 candidate
  → room DO: CAS promote manifest → truncate acked tail
```

Refuse to compact oversized recoverable state in a Worker; migrate/shard or
hand off to the fat host. Do not raise the Worker cap to “almost 128 MiB” as
a substitute for sharding — the multiplier and concurrent isolate noise leave
little headroom.

### Packs

A **pack** is only a transport efficiency layer: one HTTP request whose Worker
response multiplexes many shard payloads. It is not a second data model and
not a single live object shared by many DOs.

Worker implementation rules:

- Stream; do not buffer whole packs in memory
- Bounded concurrency when faning out to per-glyph DOs + R2
- Per glyph, recoverable state is `R2 baseline + DO tail` (fresh edits need
  not be compacted to R2 first)
- Cap batch size per request; schedule remaining ids in further batches —
  capping paces work, it does not drop updates

### Transfer progress and cancel

Bulk seed and hydrate are user-visible transfers. Progress UI lives in
`webapp/js/ui/transfer-progress.ts` — a general dialog, not CloudPlugin
chrome — so any document-set I/O can reuse it.

The bar is **receipt/frame counted**, not a fake timer:

- **Seed:** one step per pack receipt (or per-shard POST completion)
- **Load:** one step per hydrated shard frame (or per-shard GET completion)

The adapter **yields to the event loop** between shards (`yieldToUi`) so the
dialog paints and Cancel/Escape remain clickable. Do not run seed/hydrate in
a tight synchronous loop on the main thread.

Cancel sends `AbortSignal` on in-flight HTTP. The Worker pack seed/hydrate
loops stop at `request.signal.aborted` so they do not keep writing after the
browser disconnects.

- **Load cancel:** abort the open. Do not delete remote shards. Drop any
  in-memory document set that was not yet installed as the current font.
- **Seed cancel (and failed pending seed):** abort the current pack, then
  `POST /api/cloud/assets/:id/abort`. Website abort is idempotent: it
  enumerates server attestations, asks the room Worker to reset **empty**
  seed Durable Objects (`lastLogId` and `lastCheckpointLogId` still 0) and
  delete those exact checkpoint objects, then clears attestations and
  reservations. Public `POST /room/:assetId/pack/discard` is gone (`410
  discard_removed`); clients must not select R2 prefixes.

Late Worker writes that race past abort are still under the pending asset;
abort + discard is the rollback. Do not leave a pending asset with live
shard bytes after the user cancelled Save As.

## WAL, reconnect, and `connected`

`connected` is not “a WebSocket opened.” Session ready is: live transport
sync, subset catch-up, WAL replay, and HTTP flush.

**Connected / degraded policy (fail-closed after first ready):**

- **First open:** if the ready barrier times out, the session may still
  report `connected` in an explicit **degraded** state so a large first
  hydrate is not fail-closed.
- **After the first ready:** later reconnect barriers that fail report
  `error` (not `connected`).

The barrier runs when the core socket changes into `connected` (first open
or reconnect), never again while it stays connected. A socket reports
`connected` once per connection: the room’s ack of each later edit does not
report it again. A glyph whose live socket has synced is never fetched over
HTTP by catch-up; the room sends that socket every update, also those
published over HTTP. The three-window spec checks that edits to the open
glyph leave and arrive as frames on its socket, with no HTTP request for it.

**Minimal traffic per edit.** An edit costs one update in each room it
changes. A glyph edit writes nothing to font-core: the glyph room reports
the revision to font-core only after the write is durable, and font-core
pushes it to every window as a text frame, so peers never fetch a glyph
before its bytes are in the room. The sender’s main window posts each changed glyph it does not hold
live once (`POST …/live`) and sends a frame for font-core, font-deps and any
changed glyph it holds live. Every other main window gets each changed glyph
once: a frame if it holds the glyph live, otherwise one `GET …/live`. Linked
windows touch no room; their main window relays everything to them, also
updates it already had. Catch-up fetches a glyph only when the revision feed
says it changed: a loaded glyph the feed does not name has not changed since
it was loaded. Each window remembers the room log id it holds per glyph and
asks only for later entries. A glyph room compacts at most a minute after
its first uncompacted write, so a burst of edits costs one compaction. When
the cursor is behind the checkpoint, the client sends `rebaseline=state` and
the room answers with the folded state in the same response. Pack hydrate
counts its own subrequests (Durable Object calls, R2 reads) and returns the
shards past its budget in a DEFERRED frame; the client asks for those again,
so folding many uncompacted tails never exceeds the Worker subrequest limit. The three-window spec and the fuzz’s single steps assert
this against each room’s own update counters (debug status, local stack;
on staging, against what the sender sent).

**Collaborator cascades ahead of catch-up.** A collaborator’s edit of a
glyph a window holds live arrives at once, but the drawings it recomposes in
other glyphs (automatically aligned composites, metrics-key widths) only come
by catch-up, after the sender has posted them and its core stamp has gone
out. So the receiving window (main and linked alike) runs the same cascade
itself on a collaborator’s live packet (`remote-cascade-preview.ts`): in its
model with recording off, and in its worker as a preview overlay for the
compile. Nothing reaches its documents, history or the rooms. The stored
drawings stay the authority: a catch-up or packet that brings a previewed
drawing replaces the preview, and the cascade is run again from the current
base in case a newer edit is still ahead of it. A preview whose stored drawing
does not arrive within 10 seconds goes back to the documents. A window busy
with its own drag or key burst skips the preview and keeps its state. The
three-window spec holds the invitee’s catch-up of the recomposed glyph back
and checks that the invitee already shows it, with the traffic unchanged.

Every byte a window applies reaches its compile worker, in order. An update
the window’s document already had, or holds pending until an earlier one
arrives, still goes to the worker, held and merged in front of the next
update for that document. A queued worker document replace reads the
document when it runs, so updates forwarded in between are not overwritten.

Reconnect sends `sync-request` with integer `checkpointLogId` and
`appliedLogId`, then applies tail replay or `rebaseline_required`, then
resends unacked WAL rows in `dependsOn` order. There is no
`sync-complete` / state-vector / retarget handshake.

WAL keys are `(assetId, documentId, clientTransactionId)`. Each row
carries update bytes, optional `dependsOn`, and `documentId`. There is no
byte-less prepared phase and no generation quarantine. One pending count
comes from the WAL. Disconnect must not zero `pendingSyncCount`.
`tail_full` is read-only. Save As and Open are exclusive.

**Offline limit.** A main window that has been connected keeps taking edits
while it is disconnected, for at most `OFFLINE_EDIT_LIMIT_MS` (five
minutes, `offline-edit-limit.ts`). Past that, `canMutateCurrentAsset()` is
false, and the next `connected` reloads the window instead of merging.
The tracker's level drives the offline strip (`offline-strip.ts`):
`offline` after `OFFLINE_NOTICE_DELAY_MS` (five seconds) without a
connection, `paused` at the limit. The browser's `offline` event starts the
clock before the socket notices. Main relays the level to linked windows
(`offlineLevel` in the connection relay state). The reconnect also checks elapsed
time, because timers stop while a computer sleeps. Edits made before the
pause stay in the WAL and replay after the reload. Linked windows follow
main’s relayed `canMutate`.

Sparse open plans from live `font-deps` (not a published generation
manifest). Live rooms are the only content truth.

## Who chooses glyphs; who computes closure

### Seeds

The **client** chooses seeds from product intent:

- active glyph
- text-run / paragraph characters, resolved through core’s **cmap/catalog**
  (`codepoint → glyphId`), not by inspecting unloaded glyph shards
- catalog range (Unicode block, filter) via the same encoding index
- policy `all` for small fonts

Without a core-resident character map, encoded text cannot become a seed set
until every possibly matching glyph is already hydrated — which defeats lazy
hydration.

### Full downloadable closure (compile; no outline hydrate)

Local **compile** subset is GSUB + **upstream** components only — the same
algorithm as `close_layout` then `expand_closure_with_component_deps`.
Downstream composites of the seed are **not** in the compile subset.

```text
seeds
  → (A) OpenType layout closure     // features + catalog names
  → (B) forward deps-index expansion  // components, metrics-key edges
  → hydrate missing ids from R2/DOs
```

**(A) Layout closure** uses babelfont’s existing `close_layout` preprocessor
(already used by the browser editing subset / WASM
`prime_layout_closure_cache` path). Inputs:

- feature source from `font-core` (`font.features` → FEA)
- glyph **name** universe from the lean catalog (not outlines)
- seed glyph names

`close_layout` parses the FEA AST and walks GSUB reachability (single /
multiple / alternate / ligature / reverse-chain subst, class defs, multi-round
lookups). Today’s API takes `&Font` for convenience; semantically it only
needs `{ features, glyphNames[], seeds }`. Empty name-only glyph stubs suffice
in babelfont tests — outlines are irrelevant.

**(B) Dependency-index expansion** then (or interleaved to fixpoint) adds
transitive component and metrics-key prerequisites via `font-deps`, matching
what the WASM path today does with `expand_closure_with_component_deps` after
`close_layout` — except the sharded world reads the deps index instead of
walking hydrated drawings.

Prefer computing this on the client once core + deps are loaded. A Worker may
run the same algorithm if given seeds, core features/catalog names, and the
deps artifact — still without opening glyph Y.Docs.

### UI sparse hydration (graph sufficiency)

Editing hydrate for a user-chosen seed set is **not** the compile subset.
Compile is layout + **forward** deps only. Editing must also reverse-close
composites (so opening `a` loads `adieresis`) and then forward-close nested
outline parts (so `adieresis` still loads `dieresiscomb`). Sidebearing
sources (`n`, `l`, `o`) load as **hidden** support, not working tiles.

Implementation: `computeSparseHydrationPartition` in
`webapp/js/filesystem-plugins/cloud-font-deps.ts`. Tests:
`webapp/tests/cloud-glyph-catalog.test.js`.

#### Building `font-deps`

Glyph shards are authoritative. `font-deps` is a denormalized forward graph:

```text
deps.edges[sourceUUID][targetUUID] = component | metrics-key | both
```

- **component:** outline `reference` (and catalog `componentIds` when present).
- **metrics-key:** `leftMetricsKey` / `rightMetricsKey` / `widthMetricsKey` and
  Glyphs `metric_left` / `metric_right` / `metric_width`, parsed against
  longest-first glyph names (`=n`, `=|l-5`, `==a@-20`).
- **both:** the same target is a component **and** a metrics key. Do not infer
  edges from glyph names. Unresolved names are omitted. No reverse graph is
  stored; invert in memory.

Write the full index on **cloud seed**. Patch **that source row** on live
component or metrics-key commits (`getPathSegments`, not `split('.')`). Do
not rebuild the whole index on open. Do not rewrite `font-deps` while HTTP
glyph hydrate applies shards. The sparse **working set is in-memory only**
(`PatchSyncEngine`); never persist it in `font-deps`.

#### Which glyphs to hydrate

```text
seeds     = cmap(`?text=`) and/or Download Glyph(s) names
layout    = FEA substitution targets of seeds only   // close_layout(seeds)
origins   = encodedBases(seeds) ∪ layout
            // composite seed adieresis → non-mark component a
            // do not treat layout alts (a.ss03) as encoded-base origins
reverseW  = reverse*(origins) over component and both
            // a → adieresis, aacute, ae; a.ss03 → adieresis.ss03
working   = reverseW, then forward* over strict `component` only
            // nested outline parts (dieresiscomb, e of ae)
            // previous working ids unioned only if they are not
            // metrics-key/both stems of this family
hidden    = forward*(working) over metrics-key and both   // n, l, o
            ∪ writeTargets                                // a.wide keyed to a
            ∪ forward* component of writeTargets
writeTargets = reverse*(component ∪ metrics-key) from the reverse
            metrics inheritors of working                 // a.wide.sc, adieresis.wide
            minus working
load      = working ∪ hidden
```

Hard rules:

- Do **not** `close_layout` (GSUB) the reverse set. OT stays on user-chosen
  seeds only.
- Do **not** reverse-close from hidden metrics sources (`n` must not pull
  `h` / `ntilde`).
- Do **not** put metrics-key or `both` stems in the working set. `a.ss03 → o`
  (`leftMetricsKey: "o"`, often stored as `both`) loads `o` **hidden**. Reverse
  from `o` would walk Latin.
- Forward working close is **strict `component`**, not `both`. Reverse
  working close **does** follow `both` so composites that also inherit
  metrics from their base still reverse-close.
- Hidden glyphs are resident for compile/sidebearings. Overview shows a faint
  tile. Download Glyph(s) may promote a hidden glyph to a seed (then it
  becomes working and reverse-closes *its* family).

#### One plan, one fetch

Sparse `?sparse=true` open:

1. HTTP `font-core` + published `font-deps`.
2. Overlay **live** `GET …/shards/font-deps/live` before planning (published
   deps is often empty or stale).
3. Compute `load` once. Fetch every missing glyph shard. Then show the font.
4. Do **not** paint a seed-only set and expand composites after the live
   WebSocket attaches.

A later body-named component absent from deps may trigger one repair fetch
(fixed point). That is not a second UI stage. Layout closure for arbitrary
CJK feature sets can still explode past browser budget. Bound hydrate size;
beyond budget use subset compile or server preview rather than loading the
world. That budget is a product policy on the *result* of closure, not a
reason to skip layout closure.

### Hydrate and repair

1. **Hydrate** the missing `load` set (parallel per-shard GETs).
2. **Fallback:** if a loaded glyph references an id absent from deps, repair
   (request that id, patch deps). Not the steady-state path.

## Live subscription vs freshness

Persistent WebSocket subscriptions stay tiny:

| Channel | When |
| --- | --- |
| `font-core` | Always |
| Subset glyph DOs | Glyphs in this instance’s live subset |
| Other glyph DOs | No persistent socket |

When a remote edit commits:

1. Writer persists the glyph shard (outline + `sync.revision` stamp); the
   write's envelope carries the token as `glyphRevision`.
2. Once the write is durable, the glyph room posts `{ glyphId, revision,
   logId }` to the `font-core` room (retried from its alarm until taken).
   Font-core keeps the newest token per glyph and pushes
   `{ type: 'glyph-revisions', seq, revisions }` to every socket. A window
   asks for `glyph-revisions-request { afterSeq }` on every connect.
3. Every cloud-connected instance must catch up — not best-effort. Peers GET
   `/shards/glyph:<id>/live` (DO live state). Apply as a checkpoint; retry
   until the stamp is present. Cap 4 in flight. Broadcast the result to linked
   windows.

Do not catch up from a stale R2 baseline. Switching the active glyph:
subscribe the new shard (catch up first if needed); drop the previous socket.

## Live scaling limitations

Per-shard sockets remove a whole-font connection pool. They do **not** mean
live collab is unbounded except for isolate RAM.

**Session size is `font-core`.** Every editor keeps a WebSocket on `font-core`
(and usually `font-deps`). `MAX_AUTHENTICATED_PEERS` (**32**) is measured
FontRoomDO admission (slow-peer `1013`), not Cloudflare’s hibernation ceiling.
Glyph DOs can each take 32 as well, but the 33rd collaborator fails on core.
Glyph count does not multiply how many people can sit in one font.

**Isolate 128 MB is already converted into smaller gates.** Live DOs do not
keep a `Y.Doc`. Peak is sockets + SQLite tail + one in-flight packet
(≤256 KiB). Product admission is **5 MiB/shard**, **256 KiB/packet**, dirty
hard **~257 KiB** then `tail_full`. A busy glyph does not grow toward 128 MB;
it refuses or waits on compact. Compaction and validation run in **other**
isolates with the same envelope.

| Limit | What it actually bounds |
| --- | --- |
| 32 authenticated peers | People in the font (`font-core`); not 32 × glyph count |
| 8 unauthenticated sockets | Pre-auth on that same DO |
| 5 MiB shard / 256 KiB packet / `tail_full` | Size of one shard and one edit (isolate last-OK × 0.7) |
| Hot glyph journal | Writers on one `glyph:<id>` (one SQLite, one validator hop) |
| Browser working set | core + deps + live subset; not 65k outlines |
| HTTP catch-up / packs | Glyphs without a sticky socket; pack batching and origin concurrency, not the 32-peer cap |
| `accessEpoch` fan-out | Invite/revoke to hub + known shards; scales with shard count, not typing |
| Storage | One SQLite + R2 checkpoint per shard (N DOs to bill and wake) |

Local `workerd` does not enforce production’s ~six HTTP/1.1 connections per
origin. Huge parallel per-shard HTTP hydrate can look fine locally and starve
production. Packs are the bulk path so hydrate is not thousands of simultaneous
shard fetches.

Full-font compile stays off this path (session VM). Do not subscribe a builder
to every glyph DO.


## Linked windows (same browser)

Main window is the only cloud WebSocket client; it relays to linked windows
over `BroadcastChannel` (`WindowSync`). Packets are document-scoped
(`documentId`: `font-core` | `font-deps` | `glyph:<id>`). Main relays the
glyph revision feed to linked windows (`glyph-revisions`), and sends the
whole list before `full-state-end`.

Each window keeps core + deps always, plus the same glyph docs main has
resident. Bootstrap is `full-state-request` answered by `full-state-begin`,
batched `full-state-glyphs`, and `full-state-end`. That set is core, deps,
and every live glyph Y.Doc on main — the full font when main is fully
loaded, the hydrated working∪hidden set when main is sparse. Core still
carries the catalog, so the overview count matches main. The linked worker
is seeded with `seedWorkerDocumentSet` only after `full-state-end`. Linked
windows do not attach a cloud live session and do not HTTP-fetch their own
glyph closure on open.

A linked window asks main to hydrate (`hydration-request`). Main performs
the HTTP fetch and relays new shards plus `sparse-residency` (working ids,
resident ids, preview-only). Cloud HTTP catch-up on main is fanned out on
BC as the full glyph document main now holds, also when main connects a
glyph socket: a tail alone could build on structs a linked window lacks,
which Yjs then holds back for good. A MetadataFree glyph packet
(`window-sync.catch-up`) on a linked window is applied as
`applyDocumentCatchUp`.

A client's updates to one glyph must reach the room in order: an update
that arrives before the one it builds on is held back (its deletions apply,
its inserts wait), so a drawing briefly reads without a width or anchor
position. HTTP publishes therefore carry the glyph's earlier
unacknowledged WAL rows, merged; receivers keep the last good value of such
a drawing instead of throwing, so the socket stays up until the missing part
arrives. Catch-up retries until the glyph has the revision the feed named.

Undo stays with the author of the edit. A main window and its linked
windows share one history; packets between them are undoable in each.
Collaborator packets main relays (`fromCollaborator: true`) are applied
with `captureInUndo: false`, as main applies them from the socket, so a
linked window can never undo another account’s edit, or the same
account’s edit from another browser. Catch-ups never enter history, and
neither does the message history a room sends when a socket connects:
it goes to the collaboration log, which the History view lists as
collaborator items.

**A linked window takes over as main.** An edit relayed to main isn’t safe
until the room has it. Each linked window keeps its own relayed updates and
drops them when main’s `cloud-connection-status` lists their serials as
`confirmed`, which main does only while no relay, persist or queued packet is
under way and the room has every edit, and for each window only up to the
first message that didn’t come. From 500 on, the kept updates are merged into
one per document, or a few where one message would be too large. When main is missing or closing, the
linked window writes the rest to the WAL (`storeUnconfirmedEdits`,
`webapp/js/main-takeover.ts`). On “Make this the main window” it also collects
the other linked windows’ updates (`hand-over-edits`), then reloads as main,
and the normal session restore sends the rows. They are ordinary WAL rows with
the original updates, so an edit the room has already is a no-op, and neither
the stored data nor the room protocol differs. Each window appends the rows
the log lacks, beside main and the other windows, so a row can stand before
one it builds on, which the room would refuse. Loading the log
(`CloudDurableWal.load`) therefore orders each document’s rows by what they
build on (`webapp/js/cloud-wal-order.ts`), in memory only.

| Path | Linked windows |
| --- | --- |
| Local sync | BC, multi-doc packets |
| Cloud live | Main multiplexes DO sockets for the window group |
| Passive glyphs | Core dirty + HTTP live catch-up, then BC relay |
| Worker seed | `seedYdoc` document set (`state` bytes per shard) |

## Seeding

1. Client (or materializer) uploads shard baselines to R2 (core, deps, glyph
   packs).
2. Worker verifies size/hash; DO **adopts manifest metadata only**.
3. No DO applies full Yjs state into memory.

Initial seed is also when the deps index is first built: the seeder already
has full glyph bodies locally.

## Local vs full compilation

### Local editing compile (browser)

1. Load core (+ deps index as needed)
2. Resolve seeds from UI/text
3. Compute **compile** closure: `close_layout(seeds)` then **forward** deps
   (not `reverse*`)
4. Hydrate missing shards
5. Assemble ephemeral font from loaded shards
6. Existing subset / compile pipeline on that assembly (`RetainGlyphs` et al.)

Never treat unhydrated as absent. **Editing** hydrate (browse/edit a seed)
uses UI sparse hydration (`reverse*` then forward-close). **Compile** uses
the two-phase forward-only algorithm so packs and compiles agree with
`prime_layout_closure_cache`.

### Server full-font compiler (proofing / export)

Full binary builds for fonts over browser policy are a **multi-core VM (or
container) job** — never a Durable Object and never a browser holding the
entire CJK outline set. The builder uses the **same shard model and update
semantics** as the editor; it does **not** open 65k glyph DO WebSockets.

```text
R2 baselines + DO tails
        │
        ▼  hydrate policy `all` (HTTP packs)
Full-font builder VM  ── font-core WS (dirty / revision)
  (multi-core fontc)  ── HTTP catch-up for dirty glyph shards only
        │
        ▼  OTF/TTF artifact
Proofing browser tab  ← stream / poll binary (+ stale/building status)
```

**Rough pipeline**

1. **Cold start:** HTTP hydrate `font-core` + `font-deps` + every
   `glyph:<id>` from R2 packs (Worker-streamed), apply outstanding DO tails
   the same way a client recovers recoverable state (baseline + tail).
2. **Materialize** one in-process babelfont (or fontc IR) for the full font.
3. **Compile** with native fontc using **real multiprocessing** (unavailable
   in browser WASM).
4. **Publish** the binary (R2 object and/or direct stream) with a revision id
   tied to the core/deps/glyph shard manifest used for the build.
5. **Proofing client** loads that binary into HarfBuzz (or downloads for
   export). UI shows building / ready / stale relative to the live room.

**Live updates (same language, different residency)**

| Concern | Editing browser | Full-font builder |
| --- | --- | --- |
| Hydrate policy | Working set (`all` only for small fonts) | Always `all` |
| Live DO sockets | `font-core` + active glyph(s) | `font-core` only (optional build-control channel) |
| Glyph freshness | Dirty signal + HTTP catch-up | Same: patch only touched glyphs, enqueue rebuild |
| Optional trigger | N/A | Commit / compaction hooks enqueue builds without a long-lived subscriber |

Do **not** subscribe the builder to every glyph DO. 65k live sockets would
dwarf the compile cost. Core dirty fan-out + selective glyph catch-up (or a
build queue) is enough and stays aligned with how passive hydrated glyphs
already refresh in the editor.

**Debounce and status.** Full CJK compiles are tens of seconds to minutes.
Debounce rebuilds on edit bursts; proofing tabs must tolerate lag and show
stale-vs-current clearly. Live updates reuse the editor’s **document-patch**
language (core dirty → HTTP glyph catch-up → rematerialize). Expect mostly
**full native fontc recompiles** after that — the warm machine’s win is
avoiding re-hydrate + IR rebuild every edit, not fine-grained fontc IR reuse
(unless measured later).

**Where it runs (recommended infrastructure).**

Never a Durable Object or Worker isolate. Same fat-process class as the
oversized-shard / migration compactor — not the steady-state Worker
compactor.

| Mode | Host | When |
| --- | --- | --- |
| **Interactive proofing (default)** | **Session-scoped Fly Machine** (or equivalent microVM): start when a proofing client attaches, stop/suspend after idle | Needs the full font resident for the editing session |
| One-shot export / offline build | Same image as a queue job; scale to zero after publish | No live listen required |
| Cloudflare Containers | Acceptable CF-native alternative for lighter fonts | Max instance is **12 GiB**; fine for Plangothic-class, tight for heavy multi-station peaks |

**Session model (interactive).** One machine per active proofing session (or
per asset while proofing is open), sized from the RAM table below (**8 GB**
Plangothic-like, **16 GB** heavy CJK VF). Lifecycle:

1. Collab Worker (or proofing control API) starts the machine.
2. Machine cold-hydrates all shards once, materializes IR, compiles, publishes.
3. Stays warm: `font-core` dirty channel + HTTP catch-up for touched glyphs →
   debounced recompile → new binary revision.
4. On proofing disconnect / idle timeout: suspend or destroy. Persist only R2
   shards + last binary artifact — do **not** keep full-font RAM between
   sessions.

**Cost vs spin-up.** Bill **RAM × session hours**, not 24/7 per asset. OS/container
cold start (≈1–3 s, or ~1 s Fly resume-from-suspend) is noise next to first
hydrate of a ~100–450 MB CJK glyph set. Therefore: keep warm for the session;
scale to zero between sessions; never hydrate-from-cold on every edit.

Do **not** use a shared always-on fleet until concurrent CJK proofing rooms
justify it. Do **not** use scale-to-zero **per edit** — that re-pays hydrate
cost and ruins interactive feel.

### Rough RAM estimates (order of magnitude)

Measured compact JSON from the sibling CJK sizing experiment
(`cjk-collab-sizing/results/sizing.md`), ~65k-glyph class:

| Source (compact JSON) | Glyphs | Glyphs JSON | Core JSON | Notes |
| --- | ---: | ---: | ---: | --- |
| Plangothic P1 | 64,579 | ~100 MB | ~6 MB | Single station; sane core |
| Plangothic P2 | 41,994 | ~59 MB | ~4 MB | |
| Source Han Sans SC VF (TTF round-trip) | 65,535 | ~218 MB | ~133 MB | Core almost all enumerated FEA artifact; **not** target shape |
| SHS-like with class kerning (est.) | ~65k | ~218 MB | ~6–10 MB | Source-shaped features; glyphs still heavy |

In-process budgets are larger than compact JSON:

| Stage | Plangothic-like (~65k, 1 station) | Heavy CJK VF (~65k, multi-station, sane FEA) |
| --- | --- | --- |
| Shard payloads on disk / R2 | ~100–160 MB | ~200–450 MB |
| Hydrated source IR in builder | ~0.3–0.8 GB | ~0.8–2 GB |
| Peak during fontc (IR + tables + temps) | ~1–3 GB | ~3–8 GB |
| Output OTF/TTF (order of mag.) | tens of MB | tens–low hundreds of MB |
| **Suggested VM RAM** | **4–8 GB** | **8–16 GB** |

Factors that move the peak: station count, contour density, feature/kerning
complexity, concurrent builds, and whether two revisions overlap in memory.
**Do not** size from TTF-uncompiled feature dumps (~129 MB FEA prefixes alone);
keep source-shaped features in core.

Browser / DO remain unbound by these peaks: they never hold the full outline
set for CJK-scale proofing builds.

## Cross-document operations

Independent Y.Docs cannot atomically span core and glyphs. Use explicit
idempotent multi-doc ops in core for create / rename / delete / dependency
republish. Prefer immutable glyph ids and tombstones.

## Memory budgets (normative intent)

| Component | May scale with | Must not scale with |
| --- | --- | --- |
| Glyph DO | peers, tail, in-flight buffers | other glyphs, full font, compaction peak |
| Core DO | **session** peers (32), tail, lean catalog churn | glyph outlines, compaction peak |
| Worker-class compactor | one shard’s baseline + dirty tail (+ ~2–4× GC peak) | whole font; any shard over recoverable cap |
| Fat-process compactor / builder VM | oversized shard or full glyph set + fontc peak | DO / Worker isolate limits |
| Worker hydrate | concurrent stream buffers / page size | sum of all pack bytes held at once |
| Browser session | core + deps + working-set glyphs | entire CJK outline set by default |

## Migration sketch

Done in the editor: immutable glyph ids, document-scoped updates, WindowSync
document packets + linked `seedWorkerDocumentSet`, HTTP live catch-up from
the glyph DO, revision stamp-before-core-signal.

Still to do:

1. Residency + hydrate packs: compile closure vs UI sparse hydrate
   (`reverse*` then forward-close) without shipping every glyph on linked open.
2. Finish opaque-byte FontRoomDO (no Yjs import, SQLite spool, isolated
   validator before ACK) and `appliedLogId` reconnect on every shard.
3. External compaction per shard with pinned-H CAS; refuse or hand off
   oversized shards (`needs-fat-compactor` / `tail_full`).
4. Owner-authorized protocol 4 epoch + immutable asset manifests (in
   progress; mixed v3/v4 writers rejected at auth).

## Explicit non-goals (for the first cut)

- Two parallel architectures (small-font mode vs CJK mode)
- Presigned client R2 credentials as the primary design
- Generic server-side Yjs state-vector diff against a hydrated DO doc
- Loading full feature closure into the browser for arbitrary CJK fonts
- DO-owned steady-state full-state checkpointing / GC compaction
- Treating today’s Worker compactor as unlimited RAM (“outside 128 MiB”)

## Open follow-ups

Settled in v1 (do not re-open without a product change):

- Owner-subscription quotas (website source of truth; plugin + collab enforce)
- Basic quotas: `getPricingProducts().basic`
- Cmap: per-entry `codepoints` **plus** reverse `codepoint → glyphId[]`
- Browser per-shard encoded ceiling: 5 MiB (warn 75%; live commit reverts on reject)
- Worker-class compactor is `compactor` once room IDs/R2 keys are sharded
- Deps: UUID per-edge maps; reverse derived in memory, never stored
- Outlines: atomic topology + packed positions; nested numeric shape writes forbidden
- Nested JSON: leaf getters/setters; dict assign is a symmetric Y.Map diff

Still open:

- Denser cmap for CJK text performance beyond the reverse map
- Linked-window interest protocol: how precisely main aggregates active-glyph
  DO subscriptions across local windows
- Thinner `close_layout` API: `{ features, glyphNames, seeds }` without a full
  `Font` (optional cleanup in babelfont-rs)
- Layout-closure result size budget for CJK working-set hydrate
- Whether kerning / feature sources leave core after v1
- Structured feature-class membership vs AFDKO string leaves
- UX for range hydrate and “server preview required”
- Load measurements against Plangothic and Source Han Sans
- Server builder: measured fontc peak RAM on real Plangothic / SHS-source
  builds; proofing stream protocol; Fly vs CF Containers bake-off at 8–12 GB
- Fat-process compactor: when to enqueue from Worker 413 vs migrate-only;
  shared image/host pool with the session builder or separate

## Zero-hydration rooms (protocol 4)

Peak we are designing for: live DO = sockets + SQLite tail + **one** in-flight
packet ≤ 256 KiB (no long-lived `Y.Doc`). Validator = empty `{gc:true}` doc +
one packet. Compact Worker = `{gc:true}` doc of checkpoint + packet-sized tail
applies and folds — never checkpoint + merged tail + a max live packet at once.

```text
FontRoomDO: SQLite tail → one-copy fan-out
     stream rows id > L
cf-compactor: R2 checkpoint → applyUpdate gc:true drop buffers
            → optional encode-fold → encode destroy put R2
     → DO CAS promote + truncate tail
```

Live Durable Objects are an authenticated opaque-byte journal. They do not
import Yjs, hydrate a long-lived `Y.Doc`, encode snapshots, or merge tails.

**Ingress (hibernation-safe):** (1) DO checks auth, wire types, frame/chunk
bytes, metadata, and quotas. Production tokens require a monotonic
`accessEpoch`; epoch 0/absent cannot bypass a newer room epoch. Website
advances it on revoke/remove/delete and the room fans the epoch out to hub +
known shards, then closes stale sockets. Viewers cannot write. (2) Decode one
frame into `ingress_spool` (`committed=0`) keyed by connection + client seq +
transaction UUID. (3) Isolated `validator` Worker applies a throwaway
`{gc:true}` doc and callbacks digest/size. (4) Only after SQL commit: ACK and
fan-out. Failure deletes spool; no durable tail and no peer exposure.
(5) Duplicate tx/chunk and validator retries are idempotent. Bound peers,
attachments, metadata, spool bytes, dirty rows/bytes, and
`checkpoint + committedDirty + spool + incoming` under the encoded-shard
budget.

Internal manifest/export/promote/adopt routes require service-binding auth
with a scoped secret, not a caller-supplied marker header alone. Strip
internal headers at the public edge. Canonical shard names only
(`font-core`, `font-deps`, `glyph:<UUID>`); seed/create is checked against the
**asset owner’s** Website D1 entitlement and a signed shard manifest.

Writes (`update`) only **schedule** compact. They never
compact inline. Soft dirty (256 KiB or 64 rows, or 30 min
`firstDirtyAt`) alarms the Worker; 413 is terminal (`needs-fat-compactor`);
the hard dirty cap is `tail_full` (WS `error.code = tail_full`, read-only)
but compact still runs so the room can drain. Operator inbox: `GET /api/internal/cloud/shard-ops` on Website D1, also listed
on the admin dashboard Cloud Rooms table. Keep the tail; never drop
acknowledged updates.

Compaction pins `(L0, H]` and pages by **byte budget and row cap**. One
versioned length-prefixed binary protocol for `/live`, WS replay, validator
spool, and compactor pages. SQLite `room_state` is the sole authority for the
checkpoint pointer; R2 `current.json` is a post-commit cache. Mutation-history
fetch failure aborts without writing `envelopes: []`.

Existing cloud assets use an owner-authorized schema/protocol 4 migration
epoch: `POST /api/cloud/assets/:id/migrate` quiesces writers (access epoch +
`migration_status=seeding`, seed-only room tokens), the owner reseeds shards,
then `POST /api/cloud/assets/:id/manifests` atomically publishes a new
immutable `font_asset_manifests` row and CAS-switches `manifest_revision`.
Failure leaves the previous pointer readable. Rollback is
`POST .../manifests/rollback` to an earlier revision — checkpoints are not
rewritten. Mixed v3/v4 writers are rejected at auth. Catalog deletes keep
generation tombstones. A deleted glyph's shard gets a `font_shard_ops` row with
status `orphan-pending` (via `glyph-orphans`); undo within 24 hours clears it.
The hourly `website-cloud-cron` Worker then purges the room, its hub
registration, the R2 prefix, the attestation and the reservation. A font delete
is a resumable purge (rooms, R2, D1 rows) that the cron also finishes. Sparse hydrate retries until the published core/deps
revision pair matches.

Before the cron purges a glyph room it asks the room worker which marked
glyphs the font's catalog still lists (`POST
/room/:asset/internal/catalog-glyphs`, folded font-core and catalog rooms):
those keep their room and lose the mark, since windows report deletions and
undos independently and a late report must not cost a restored glyph. An
asset whose catalog cannot be read purges no glyph room.

Only the hub (font-core) rechecks the access epoch with the website every
five minutes; it passes a newer epoch it finds on to every registered room
(`POST /internal/access-epoch`), which closes stale sockets. Shard rooms wake
only for token expiry.

Reconnect carries `checkpointLogId` and `appliedLogId`. If
`appliedLogId < currentCheckpointLogId`, the client must rebaseline.

`font-core` holds catalog + cmap only. `font-deps` stores UUID edge maps
(`component | metrics-key | both`) and is repaired from converged glyph shards.

Workers live in `counterpunchspace/collab`. Cloudflare **script names** are
`room`, `compactor`, and `validator` (`fonts-room` / `cf-` prefixes are gone).
`FontRoomDO` is declared only on `room`. R2 buckets stay
`fonts-room-state` / `fonts-room-state-preview`. Target layout:

```text
collab/
  packages/protocol/          framing, constants, auth helpers
  workers/room/               public edge + FontRoomDO
  workers/compactor/          compaction isolate
  workers/validator/          Yjs ingress validation isolate
```

Editor **Preview Release** / **Release** deploy callee-first (not atomic):
validator, then compactor, then room, then website Pages, then editor Pages.
Collab `main` only runs tests. Stop on the first Wrangler failure. Local `npm run
dev` is Wrangler multi-config; room is HTTP on 8787. After the first
production deploy of `compactor`, disable the Deploy workflow on
`yanone/cf-compactor` so two CIs cannot overwrite it. Existing `fonts-room`
Durable Object SQLite does not move automatically. Matching trio: git tag +
`trio.json` (editor `developer-docs/COMPOSED_RELEASE.md`).

### Capacity (checked-in Node + Worker benches)

Run in the collab repo (`counterpunchspace/collab`):

- `npm run bench:section5` — Node matrix, room, Chromium `{gc:false}`,
  Worker apply/encode until isolate death, then `apply-capacity-limits`
- `npm run bench:capacity` — full core×kerning×features cartesian (674…20k),
  JSON/encoded/structs/heap/rss/encode-peak, compact tails, Node `{gc:false}`
- `npm run bench:browser` — Chromium page with bundled Yjs `{gc:false}`
- `npm run bench:room` — frames, export/spool pages, FontRoomDO one-copy
  fan-out, slow-peer close, `/live` one-page pull backpressure
- `npm run bench:wrangler-oom` — real **validator** and **compactor**
  bundles (`CompactSession` apply/drop/fold) on **every** §5 fixture.
  `CAPACITY_BENCH_REMOTE=1` runs on Cloudflare preview isolates (128 MB). Local
  `[limits] memory = 128` does not emit `Exceeded Memory`. Local substitute:
  V8 `--max-old-space-size=128` applying **Node-encoded** checkpoints.
  `scripts/apply-capacity-limits.mjs` writes gates when `oomFound` is true.
  This repo’s checked-in gates are from Cloudflare preview
  (`productionOom=true`, `Worker exceeded resource limits`).

Editor production graph samples:
`webapp/tests/section5-capacity.test.js` (`jsonToCoreFontMap`,
`writeFontDepsYMap` component/metrics-key/both, `writeDrawingGeometry`,
`{gc:false}` undo/merge/unsent rebaseline). Seed `POST /state` calls
`validator` before R2 put. Preferences shows a live CRDT warning and an
explicit **Clear undo history** control (`truncateUndoHistory()`).

Node `heapUsed` is a lower bound. Cloudflare preview sweep 2026-09-04
(`wrangler-oom.json`, `productionOom: true`): 220 Worker rows; seed 1.43 MB
OK; last successful **validate 8.65 MB**, last successful **compact 7.87 MB**;
first compact death was `Worker exceeded resource limits` on
`compactor-capacity-bench` at 5.54 MB (later larger applies still
succeeded after isolate restart). Lean-core 80k and high-struct 800k also
died. Last-OK × 0.7: **5 505 773 bytes**, **280 000 structs**. Product
admission is **5 242 880 bytes** (5 MiB). 10 MB is not raised (need last OK ≥
~14.3 MB).

| Fixture | Encoded | Structs |
| --- | ---: | ---: |
| V8 baseline empty doc (Worker) | 2 B | 0 |
| font-core current 1000g | 91 KB | 5 004 |
| font-core target 1000g | 57 KB | 3 004 |
| font-core target 20 000g | 1.3 MB | 60 004 |
| kerning 1k / 50k / 200k | 21 KB / 1.2 MB / 5.2 MB | 1 001 / 50 001 / 200 001 |
| features 100 KB / 1 MB | 100 KB / 1.0 MB | 7 / 7 |
| font-deps UUID mixed kinds dense 5000g | 1.2 MB | 45 001 |
| glyph topology+packed 1×5000 | 176 KB | 5 003 |
| glyph flat-nested 2×5000 | 563 KB | 40 013 |
| Node compact + 32 leaf tails | 57 KB | 3 006 |
| font-core target 1000g × 200k kerning × 1 MB features | 6.4 MB | 203 012 |
| font-core current 20 000g × 200k kerning × 1 MB features | 8.35 MB | 300 012 |
| Chromium `{gc:false}` 10k leaf edits | 198 KB | 10 001 |
| glyph packed `{gc:false}` 10k drags undo/redo | 109 KB | 57 |
| validator seed / production-core 1000g+50k+100 KB | 1.43 MB | 53 012 |
| compactor production-core + 32 leaf tails | 1.43 MB | 53 014 |
| validator+compactor production-deps 5000 dense | 1.18 MB | 45 001 |
| validator+compactor production-glyph 2×5000 packed | 356 KB | 10 006 |
| validator+compactor lean-core 80k | 5.31 MB | 240 006 |
| validator+compactor 20k×200k×1 MB (last OK validate) | 8.65 MB | 300 012 |
| compactor last OK | 7.87 MB | — |
| compactor 674g×200k×100 KB (5.54 MB) | isolate death | `Worker exceeded resource limits` |

FontRoomDO at 32 peers: slow peer `1013 slow-peer`, heap delta ≈153 KB, no
per-peer queue. `/live` pull: checkpoint then one concatenated export page
(264 KB for 64×4 KB rows) then remainder then terminal. Packed LWW deps are a
benchmark only.

| Limit | Value | Source |
| --- | --- | --- |
| Client shard encoded ceiling | 5 242 880 B (5 MiB) | Product admit; isolate last-OK × 0.7 was 5.50 MB |
| Live Yjs packet | 262 144 B (256 KiB) | Leftover under compact last-OK × 0.7 minus full shard; `settings.ts` fail-closed |
| Validator / compact transaction | 262 144 B | same as packet |
| Validator / compact decoded structs | 280 000 | last OK 400k structs × 0.7 |
| Worker recoverable compact | 5 242 880 B | 413 → fat-compactor |
| Fold output / fold threshold | 262 144 B | packet-sized fold, never a second 5 MiB copy of pending tail |
| Export / stream page | 512 KB / 64 rows | one in-flight `/live` page |
| SQLite spool | 524 288 B | two max packets |
| Dirty soft / hard | 256 KiB or 64 rows / 262 893 B | alarm vs `tail_full` (compact still runs) |
| Authenticated peers | 32 | FontRoomDO per shard; **session cap is font-core**; slow peer closed |
| Unauthenticated sockets | 8 | pre-auth |
| Metadata / attachment | 64 KB / 8 192 B | live extras / hibernation |
| Client `{gc:false}` warning | 80k structs or 3 932 160 B | Preferences; unsent kept; `truncateUndoHistory()` explicit |
| Worker bundle (dry-run) | ~980 KB / ~1.0 MB | validator / compactor |

### Docs and tests (plan §6)

Normative behavior is this file plus collab `packages/protocol` constants.
Checked-in coverage (not a second spec):

| Theme | Where |
| --- | --- |
| Ingress / reconnect / `appliedLogId` / `tail_full` / slow peer / hibernation mid-chunk / duplicate tx ids / validator never ACK | `collab/collab/workers/room/test/font-room-do.test.js`, `workers/room/test/index.test.js` |
| No Yjs in the room DO | `FontRoomDO source does not import yjs` |
| Hostile / oversize Yjs pre-ACK | `validator/test`, `validator failure never journals or ACKs` |
| Pinned compact, malformed/incomplete tail, digest mismatch, CAS 409, mutation-history abort, 413 fat-compactor | `workers/compactor/test/index.test.js`; promote dirty recount + crash-before-`current.json` in FontRoomDO tests |
| Nested writes, outline topology, last-good compile cache | `webapp/tests/nested-json-leaf-writes.test.js`, `drawing-geometry-ydoc.test.js`, `babelfont-fontc-build` last-good shapes test |
| Deps repair, over-hydrate never under-hydrate, core has no deps | `webapp/tests/cloud-glyph-catalog.test.js` |
| `appliedLogId` only after apply | `webapp/tests/cloud-adapter.test.js` |
| 256 KiB packet / 5 MiB shard reject + rollback (`settings.ts`) | `webapp/tests/collab-submit-limits.test.js`, `webapp/tests/settings.test.js` |
| Schema migration epoch, immutable manifests, rollback-by-revision | `website/test/cloud-schema-migration.test.js` |
| Catalog generation tombstones, published core/deps hydrate pair | `webapp/tests/cloud-glyph-catalog.test.js` |
| Seed-only live writes during migration | `collab/collab/workers/room/test/font-room-do.test.js` |
| Transfer progress + seed cancel discards landed shards | `webapp/tests/transfer-progress.test.js`, `webapp/tests/cancellable-shard-transfer.test.js`, `workers/room/test/index.test.js` pack discard, `website/test/cloud-asset-lifecycle.test.js` |

Local `npm run dev` in the collab repo starts room + compactor + validator
together (Wrangler multi-config). Fat compact stays out of scope. Set website
`ROOM_WORKER_URL` to the `room` origin.


