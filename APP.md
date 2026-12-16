# Preambel

This is a human-written document. Agents may alter it on request, but it must undergo human review.

# Alpha Stage

This project is in **Alpha stage**. There is no backward compatibility. Old code, old APIs, and old parameters are removed aggressively. If a function signature, parameter, or behavior is no longer needed, it is deleted entirely — not deprecated, not kept for compatibility. Always prefer clean deletion over maintaining dead paths.

# Purpose

`APP.md` is the principal authority document over how the app functions, described in human language, and translated into code and tests by agents.

# Notes

Known-good interactive glyph editor woth functional commits: 0509b80

# Counterpunch Font Editor Software Architecture

## Keeping tests up-to-sate

All rules in this document must be backed up by unit tests in either jest or playwright under `/webapp/tests/canonical/` and the unit tests must be kept up-to-date and mustn’t fail.

The tests are locking down the described functionality. They are written first and functionality implemented backwards from there, if possible. In any case, the tests control the code and carry the autority over the correct execution of the document.

The agent may use the Chrome DevTools MCP server to inspect the live app during development, but tighter and more realistic tests are preferrable.

The test files must be named (and renamed) according to their topic and tests regrouped as it makes sense.

## Further Rules

Every function must be accompanied by a human-readable description, which must also be kept up-to-date.

Multi-phase lifecycles — especially live collaboration connections, per-glyph transport ownership, linked-window bootstrap and liveness, worker document sync gates, and post-edit compile loops — must be modelled as explicit state machines (discriminated unions with explicit transitions) rather than loose combinations of booleans, nullable timers, and parallel maps. Impossible states must be prevented by the type system, and every transition must cleanly release timers, promises, and resources from the state it leaves.

Wherever the `cmd` key is mentioned, on Windows and Linux the `ctrl` key is to be used instead.

## Signing In

Signing in never navigates the editor page, so open and unsaved fonts stay open. Everything that needs an account (Cloud, the Assistant, plugins, Settings) opens the same sign-in dialog, and callers that ask at the same time share one dialog. The dialog asks for an email, then the 6-digit code the website emails. The code is one unbroken word in the email so a double-click selects it. Pasting or autofilling a whole code submits it right away; pasted text such as the email's subject line is fine. A wrong code keeps the dialog open, says how many tries are left and selects the field for the next try. Resend is available after 30 seconds, and the previous code keeps working, in case its email arrives late. After 10 wrong codes in 24 hours the account stops accepting codes for a while.

The website returns the session to the editor in the verify-code response, and the editor keeps it in its own `editor_session` cookie. Other open editor tabs sign in and out with it. Signing in from anywhere replaces the signed-out Cloud panel with the font list. Website pages that need the account, such as **Account** in the Assistant, open in a new tab. The website login page uses the same codes.

## Launcher, Font Windows and Files on Disk

Counterpunch starts with the launcher (`launcher.html`); the installed app opens it too. An editor window without a font goes to the launcher. The launcher starts new fonts, opens fonts from this computer, the cloud, GitHub and browser storage, and lists recent fonts per place. It stays open next to the fonts. Hovering a font that isn’t open shows its action: a font on this computer can be removed from the list (the file stays), and a font in browser storage or a cloud font the user owns can be deleted after a confirmation. The example fonts in `examples/examples-manifest.json` (the sample font Fustat, plus fixtures in test mode) can’t be deleted or renamed, in the launcher or the editor: font windows rewrite them into browser storage on every start, and the launcher writes any that are missing, so the sample font always opens. Deleting a cloud font purges its rooms, stored objects and database rows on the server, for everyone it was shared with. File → Open… (`cmd+O`) in a font window brings the launcher forward, or opens it again.

Every font opens in its own window, named after the font’s document key (its file URI, or `new://<id>` for a font that was never saved). The launcher and all font windows are opened from each other, so they can reach each other’s JavaScript directly. Opening a font that is already open in such a linked window brings that window forward instead of opening it twice. A font open in a window the others can’t reach (restored by the browser) shows as open; opening it again moves it into a linked window, unless it has unsaved changes there. Same-font windows (Window → Open In New Window) are views of one font, not font windows of their own.

Fonts on this computer open with the system’s file pickers; there is no project folder. A font on disk is a document with its own id and the handle the user picked, and its URI is `disk://<id>/<name>`. Packages and `.designspace` that need the folder they are in ask the user for that folder, starting the folder picker there. Saving writes back to the picked file or folder.

Fonts the file manager opens arrive in a window of their own. When Counterpunch is not running, that window opens the first font itself. Otherwise it hands its fonts to the running windows and closes, and every Counterpunch window shows the same confirmation; a click in any of them opens the font, and resolves the confirmation everywhere. A font that is already open is brought forward instead.

Fonts from public GitHub repositories open transparently without signing in or providing a token, either from the launcher’s **GitHub** group or directly via `?file=https://github.com/…` or `?file=github://…`. Public file reads come from `raw.githubusercontent.com` (zero REST API quota), falling back to the GitHub Contents API for private repositories or when raw reads fail; when API reads are required for a multi-file source (`.ufo`, `.designspace`, `.glyphspackage`), Counterpunch pre-computes the file count from the git tree and warns before reading if it exceeds the remaining hourly quota, and any rate-limit hit offers to sign in immediately (raising the limit from 60 to 5,000 requests/hour). One sign-in serves the whole editor: **Connect GitHub** signs in through GitHub OAuth in a popup (`repo` scope, run by the website), and **Token** / **Use an access token** accepts a pasted personal access token. **Add repository or URL…** works with or without signing in, accepting `owner/repo` or any GitHub URL (repository, `/tree/`, `/blob/`, `/pull/`, `/commit/`, `/releases/tag/`, or `raw.githubusercontent.com`). **Open…** lists each added repository with a branch, pull request (including draft and fork PRs), and tag switcher. A font’s document key is `github://<owner>/<repo>/<path>` or `github://<owner>/<repo>@<ref>/<path>`, so different branches, PRs, tags, and commits never share a key, and recent GitHub fonts show their repository and ref.

Saving to GitHub prompts to sign in on demand if the user is signed out or the token expired. On the first save in a window, Counterpunch asks where to save based on the opened ref and the account’s permissions: commit directly to the current branch or open PR head branch (including writable fork PRs), create a new branch (with optional regular or draft pull request), or — when the account lacks push access — fork the repository server-side (syncing an existing fork with upstream first), push a branch to the fork, and open a cross-repo pull request. Later saves in the same window commit straight to that chosen branch with an automatic message naming what changed (up to five glyphs by name, more as a count, “font data” for info, stations, kerning or features, and “Update <Font>” for full saves). Text files in `.ufo`, `.designspace`, and `.glyphspackage` commits are sent inline in `POST /git/trees` to produce a single atomic commit without per-file blob upload storms. Save As to GitHub is always selectable, prompts for sign-in if needed, and accepts any added repository or typed `owner/repo` plus folder.

Save As asks for a name, a writable format and where to save: this computer, the cloud, GitHub or browser storage. It starts where the font lives; a new font starts at the last destination used, else this computer. The cloud follows the same eligibility as the rest of the editor. Saving over a font that is open in another window is refused.

Every save, of any font to any place, shows the busy cursor while it runs, from after any location picker until it has finished or failed. A save that fails shows its reason in a notice at the bottom of the window.

Save in a linked window (Window → Open In New Window) saves through the font's main window, which holds the file, a folder source's layout and the access to them; the linked window is clean afterwards only if the main window's save succeeded. While the main window can't be reached, the linked window saves as it would on its own.

In Python, `OtherFonts()` returns the fonts of the other linked font windows. Changes to them land in that window's own history, sync and compile, as if a script had run there: each window opens an edit session the first time a script asks for it, and the sessions close when the script ends.

## Updates Across Windows

Preferences includes an **Automatic updates** switch, enabled by default (including for existing users).

When **Automatic updates** is on:

- On a cold launch (no other Counterpunch tab or app window is open) or when reloading the last remaining open window, the service worker checks `build-info.json` with a short timeout (falling back immediately to the cached build when offline or slow). If a newer build is published — or a new worker is already waiting — Counterpunch shows an update message in the loading screen, installs and activates the new version, and reloads straight into it.
- While other Counterpunch tabs or font windows are open, a new version downloads in the background and waits. Newly opened tabs stay on the running version until all windows have been closed (or the last open window is reloaded) or the user clicks **Update** (Preferences in a font window, or the notice at the bottom of the launcher’s left bar).

When **Automatic updates** is off, Counterpunch never updates automatically — not in the background, not when closing all windows, and not after restarting the browser. New service worker installs are rejected unless the user explicitly clicks **Update** after checking in Preferences.

Both update notices show the new version number, a **Changelog** / **What’s new** link and a question-mark button that opens a “How updates work” dialog with this explanation. When the new version takes over, every open window follows: the launcher and every font window without unsaved work reload into it right away. A window with unsaved changes, unsynced cloud edits or a save in progress keeps them on the old version and offers a reload in a notice that stays until it is used. A same-font view window follows its main window. The launcher checks for updates like the font windows (when automatic updates are on) and keeps its notice until the update is applied.

Linked windows only link with windows of the same build. A window still on the old version counts as unreachable for the others: it shows as open in the launcher, opening its font again moves it into a window of the new version (unless it has unsaved changes), and `OtherFonts()` does not include it.

## Document Collaboration

Yjs is the single source of truth for all edits. Reliable document convergence is the primary design goal.

The Patch Engine must treat Yjs diffs as authoritative for normal edits, undo, and redo. Replay targets are allowed only as narrow metadata for efficient cache refresh and compilation. A short human-readable edit summary must also be attached, along with edit-source metadata such as mouse, keyboard, or Python, for display in the history view.

Canvas undo, redo, and History reachability include a history item on every drawing of the originating glyph that the item actually wrote. Edits that update several drawings of one glyph — such as changing component automatic alignment across linked drawings — must be undoable from any of those drawings, not only from the first drawing recorded in the transaction. Downstream glyphs in the same packet stay off that canvas stack, including when the packet also carries cascading recomposition snapshots or `workerReplayTargets`. Canvas undo-surface affinity marks Editing View–owned font-root edits (text-mode kerning, kern-group membership, promoting a guide to a station); it must not make a drawing-origin item reachable from other glyphs. The History origin subtitle names a specific drawing only when the item wrote exactly one drawing of that glyph. The Editing View undo surface covers both outline edit mode and text mode. An explicit undo surface must not fall through to the font undo stack when its surface filter is empty.

Only the author of an edit can undo or redo it. A window’s history holds the edits made in that window and in the other windows of the same browser session (a main window and its linked windows share one history). A collaborator’s edit — another account’s, or the same account’s from another browser — never enters this history, whether it arrives on a live socket, as a catch-up, relayed by main to a linked window, or in the room’s stored history when a window connects to a document, so no window other than its author’s can undo or redo it; the History view still lists it as a collaborator item. An author’s own undo or redo is refused when a collaborator has since edited what it would revert.

Undo and redo may append coarse control rows to the change log so the history UI can rotate items between active and undone stacks, but those control rows are history-only metadata. Every post-commit consumer must still process clones of the original forward semantic entries from the same authoritative Yjs delta. There must not be a second undo-specific or redo-specific local emission path beside the normal committed Yjs update flow.

Committed post-commit reactions must also be driven from that same authoritative Yjs packet. After `PatchSyncEngine` emits or applies a committed Yjs update, both the local sender and every remote receiver must enter the same serialized committed-change funnel for edit-type inference, editing-compile wakeup, and glyph-overview invalidation. After each processed edit, any transient compile or edit-source state must be cleaned up again so one edit cannot poison the next one. Sender-local save helpers may prepare model state or arm trailing debounces, but they must not run a separate committed reaction path in parallel.

Idle committed packets (local, remote, undo, redo) capture a lock on **this** window’s canvas, then re-apply it after model sync and after the editing-font reshape. Canvas paint is deferred while that lock is pending; the first visible paint is the reshape consume. That reshape consumption covers `full`, `kerning-only`, and committed `outline-only` / `anchor-only` applies — not only the full-compile path. They do not replay another window’s gesture lock. Edit mode keeps the active glyph origin screen-stationary: LTR uses the glyph-space lower-left `(0, 0)`, RTL uses the lower-right `(xAdvance, 0)`. Keyed LSB realignment from outline or component moves — live, local commit, remote, undo, or redo — instead keeps this window’s active glyph advance right edge screen-stationary (LTR `xAdvance`, RTL `0`). Any idle explicit sidebearing packet in edit mode — local, remote, undo, or redo — keeps this window’s active glyph drawing bounding-box center screen-stationary. There is no separate undo/redo sidebearing pan or live-advance preview; the idle lock is the only viewer rule. Text-mode kerning value/group packets keep the pair’s reference glyph screen-stationary so the caret can move with the overlay; other text-mode packets keep the caret screen-stationary. Live drags and live sidebearing bursts on that window still bypass this lock and apply their own live anchor (opposite edge for keyed outline/component drags; bbox center for explicit sidebearing). Keyboard zoom and collapse-resize still lock the edit-mode bbox center independently of this idle funnel.

Forward patches are generated only on the receiving side, on the fly, from the incoming binary Yjs diff for human introspection. They are shown in the history item's info popup, but they must never be used to replay, rebuild, or update font data. Yjs alone defines document state.

Binary Yjs updates (not RFC 6902 forward patches) are the authoritative transmission format for keeping the Rust WASM compilation worker’s cache current during normal editing. The worker maintains its own `yrs::Doc` (a Rust port of the Yjs CRDT), and the JavaScript `PatchSyncEngine` forwards every local and remote edit-time Yjs binary update directly to it via `applyYjsUpdate`. This eliminates the need to transmit the full babelfont JSON string on every edit. The main font cache (`CANONICAL_JSON_CACHE`) is rebuilt from the Rust Y.Doc on each update. The subset compilation cache is kept up-to-date using the list of changed glyph/drawing identifiers returned by `apply_yjs_update`.

The editing layout-closure cache represents the closed glyph set for the current text buffer and selected OpenType feature set. Visual edits to outlines, anchors, sidebearings, components, guides, or visual drawing data must update glyph data inside that existing closed set without invalidating or re-priming layout closure. Layout closure may be invalidated only when the editing text/subset changes, the selected OpenType feature set changes, feature source data changes, or glyphset-level structure changes.

For normal editing there are no escape hatches: no full babelfont JSON resend, no full Yjs-state resend, no `storeFontJson`, no `initYdoc`, and no other full-document repair transport may be used to make Rust catch up. If an edit, undo, redo, Python edit, feature-code commit, or linked-window edit cannot keep Rust correct through incremental Yjs updates alone, that is a bug in the editing pipeline and must be fixed there rather than papered over with any full-state fallback.

Full-document transport is reserved for bootstrap from external sources only, such as opening or importing a font into a fresh Rust worker state. Once a document is open and editing has begun, steady-state document convergence must remain incremental-only.

### Cloud sync vs. local window sync

Font data is a **document set**: `font-core`, `font-deps`, and one Y.Doc per
`glyph:<id>`. Outlines live only on glyph docs. The compilation worker is
seeded and updated per `documentId`; glyph-revision-only core packets get no packet
of their own in the worker: they, and any packet without change metadata,
are held per document and merged in front of the next packet for that
document, because Yjs leaves an update with missing earlier clocks pending
forever.

Only the main window holds cloud Durable Object sockets (`font-core`,
`font-deps`, and the sticky live glyph: the glyph open in the editor, or in
text mode the selected glyph). Linked windows talk to main over document-scoped
BroadcastChannel. Chrome stays per window (`windowUi.*`).

Each main window names its own channel for the document it holds, and its
linked windows get that name in their URL, so Save As keeps them connected.
Only main answers a linked window’s request for the document. A reloaded
linked window takes main’s document again; it never reopens the source.
Main holds a Web Lock while it lives: a linked window that gets the lock knows
main is gone and blocks itself, offering to become main. When main opens
another font, its linked windows block until it reloads them; File → New
closes them.

Edits that are not on a peer’s WebSocket subset still arrive: core publishes
`glyphRevisions`, then every instance HTTP-catches-up the glyph live vector
until `sync.revision` matches, and main relays that to linked windows.
In every window, a catch-up that changes a glyph (or `font-core`) it already
held is a collaborator’s edit like a live packet: it enters the committed
funnel, so the canvas, the overview tiles of the glyph and its dependents,
and the editing compile all take the new data. The revision stamp by itself
compiles and repaints nothing.
Catch-up is a checkpoint, not history replay. A linked window bootstraps
from the main window’s resident document set (core, deps, and every glyph
shard main currently holds), sent in batches, and seeds the Rust worker
with that set (`seedWorkerDocumentSet`) only after the last batch. The
catalog in core is the full glyph count. Unhydrated glyphs stay catalog
tiles until someone hydrates them. That fetch runs on the main window,
which then relays the new shards and the working/resident set to every
linked window.

### Sparse cloud hydration (working vs hidden)

Sparse cloud open (`?sparse=true`) and Download Glyph(s) must hydrate a
**directed closure**, not the whole catalog and not “whatever is already
loaded.” Compile subset is different: layout plus **forward** deps only, no
reverse composites.

**Seeds** are cmap hits for `?text=` and/or names chosen in Download Glyph(s).
**Layout alts** are FEA substitution targets of those seeds only. Do not run
layout closure on the reverse-dependent set.

**Working glyphs** (full overview tiles, in-memory working set — never written
to `font-deps`):

- seeds, layout alts, and encoded bases of **seeds** (a composite seed such as
  `adieresis` promotes its non-mark component `a`; layout alts such as
  `a.ss03` must not be treated as encoded-base origins)
- reverse-close over component and `both` edges from those origins
  (`a` → `adieresis`, `aacute`, `ae`; `a.ss03` → `adieresis.ss03`)
- then forward-close over **strict `component`** edges (nested outline parts)

**Hidden glyphs** (resident, faint overview tiles, not first-class working):

- metrics-key and `both` sources of working (`n`, `l`; `a.ss03` keyed to `o`)
- glyphs that inherit sidebearings **from** working (`a.wide` keyed to `a`),
  and from there every further metrics inheritor and composite, transitively
  (`a.wide.sc` keyed to `a.wide`, `adieresis.wide` built from `a.wide`): an
  edit of `a` rewrites all of them
- nested components of those inheritors

Must not reverse-close from a hidden metrics source (`n` must not pull `h` or
`ntilde`). Must not put a sidebearing stem in the working set even when
font-deps stores the edge as `both`. Download Glyph(s) must be available on
hidden tiles so the user can promote that glyph to a seed.

An edit must never reach a glyph whose dependents are not resident: the
cascade only rewrites resident glyphs and the rest would go stale. Before a
glyph is edited, its write closure (reverse\* component and metrics-key edges
in live `font-deps`) must be resident. A working nested part whose other
composites are not loaded (`dieresiscomb` from `adieresis`) stays read-only
in the outline editor while it is promoted to a seed and its family loads.
Hidden glyphs and glyphs with a missing write closure are not editable from
the glyph overview, and recording a change to one is refused. A metrics key
that names a glyph still on the server (`=Z`) downloads that glyph first, or
is refused with a notice; it is never stored without its value. A hydration
keeps the glyph open in the outline editor as a seed, so it is not demoted to
hidden mid-edit.

The launcher’s Cloud group has a “Load outlines later” checkbox that opens a
cloud font with `?sparse=true`.

Plan the full working∪hidden set from **live** `font-deps` (not only the
published snapshot) and fetch it **once** before the font is shown. Do not
hydrate a seed-only set and then expand composites after the live socket
connects. Do not rewrite `font-deps` while applying HTTP glyph shards. Do not
infer hydration from glyph names.

The graph is built from glyph bodies (component `reference`; metrics-key
strings including Glyphs `metric_*`). Keep it current: full rebuild on cloud
seed; patch the edited source row on live component/metrics commits. See
`strategy/CLOUD_COLLABORATION_ARCHITECTURE.md` (UI sparse hydration).

## The Editing Pipeline

### Central cascading recomposition engine

Live drags and committed edits share one cascade mutator:
`computeDrawingRecompositionClosure` in `webapp/js/recomposition-closure.ts`.

- **Live tick** runs `scope: 'visible'` once (mutate model + advances for
  `source ∪ recomposeTargets` only). The live funnel is **stage-only**: it
  previews the cached `{glyphName, layerId}` targets via
  `stageLiveDragPreviewFromModel` (`toCompileJSON`) and must not re-run the
  closure. After a successful nonempty stage it wakes a live compile; funnel
  queue coalescing owns "latest". A completed preview may apply while a newer
  stage is queued; it is rejected only when older than an already-applied
  preview, so continuous pointer motion cannot starve visible recompilation.
  No Yjs during drag.
- **Commit** (drag-end, keyboard, property panel) runs **one** `scope: 'all'`
  closure, stashes sync targets, then serialize-only syncs
  `source ∪ recomposeTargets`. `_syncCurrentGlyphToYDoc` must not rebuild
  autos again. Sidebearing mouseup reuses the refreshFinal stash — no second
  full closure.
- **Undo / redo** of that originating item restores the originating glyph’s written drawings, then runs the same `scope: 'all'` closure on the **current** font. Automatic composites and metrics-key inheritors re-settle. Dependents that are now manual are not rewritten from stored cascade snapshots.

**Mutation vs persistence** (do not conflate “no-op”):

- Mutation gate: rebuild/metrics change stored values only when they differ
  (APP.md sidebearing “don’t propagate no-ops”).
- Persistence gate: after live drag, automatic/metrics dependents still enter
  `changedDrawingTargets` even when mutation is a no-op, so Yjs matches the
  already-correct model.

**Drawing identity:** drawing IDs are unique per glyph. Every cascade consumer
(preview, Yjs snapshots, `workerReplayTargets`, advance refresh) must use
matched per-glyph drawing ids via `resolveDependentDrawingTarget` / designspace
matching — never reuse the source drawing UUID as a dependent id.

**Automatic `=+/-=` bake boundary:** resting model (`DOC_STORE` / `SharedUnifiedFont`), JS worker mirror, and
Rust Y.Doc always store logical composition (`Drawing.toJSON`). They must never
receive a second baked Yjs update. Live preview stages `Drawing.toCompileJSON`
into the worker-only overlay (already physical). At compile-read, Rust merges
any overlay drawings, then bakes remaining logical automatic `=+/-=` drawings into
a local font clone only — never into `SHARED_ACTIVE_FONT` / `Y_DOC` / canonical / subset caches.
In unified shared-memory mode (`SharedArrayBuffer`), `DOC_STORE` and `fontc-worker.ts`
read the same `Arc<babelfont::Glyph>` instances via `SHARED_ACTIVE_FONT`, leaving
worker `FONT_CACHE`, `Y_DOC`, `GLYPH_DOCS`, and `DORMANT_GLYPH_STATES` empty (`0` bytes).
`apply_yjs_update` clears the overlay (correct CRDT hygiene); post-commit
compiles stay physically correct via the bake, not via overlay retention.
Each overlay stage replaces the prior physical overlay atomically, preventing
drag-one component snapshots from surviving into drag two.
Sidebearing and anchor mouseup must keep `isDraggingSidebearing` /
`isDraggingAnchor` true through drain → final refresh → Yjs, then explicitly
`clearLiveDragPreview()` so in-flight live funnel stages still compile under
the correct live contract and drag-2 cannot inherit an orphaned physical overlay.
If a sidebearing/anchor funnel stage completes after the session dies, the
funnel must clear that orphaned overlay rather than leave it for the next drag.
Live preview staging must never write compile-facing (`toCompileJSON`) drawings
into resting model/storage — that poisons logical component translates and
double-bakes `=+/-=` on the next drag. Preview collectors build overlay
payloads only; resting writeback stays logical (`toJSON`).
Every Y.Doc / history / model drawing write goes through `resting-drawing-json.ts`:
Path or Component shapes only, decomposed transforms (never affine arrays),
required identity fields (`id` / `width` / `master`) preserved on replace, and
interpolator keys (`_interpolationRequestId`, `isInterpolated`, nested
`layerData`, …) stripped. History records that same resting snapshot:
`id` / `width` / `master` are filled from the existing drawing before buffering,
so undo/redo never replays a sparse interpolator fragment as a drawing root.
Sparse interpolator snapshots must not replace a
drawing map or delete `width`/`master`. JS preflight refuses `applyYjsUpdate`
when a targeted drawing is not resting JSON; a rejected worker apply reseeds
from the bridge Y.Doc instead of leaving compile dead.
Automatic drawings are mutated only by `rebuildAutomaticComposition`, never by
metrics translate/bake.

**Overlay-to-Full-Compile 100% Point-Identity:** Direct binary/TTF splicing
(`fast_ttf_patch`, `HVAR` splicing, `GPOS`/kerning overlays, and any future
live-preview fast path) is strictly a live-editing overlay for mouse drags and
keyboard bursts — never an authoritative commit path. After every commit
(`mouseup` or keyboard burst settle), the full subsetted font compiles
normally through authoritative `fontc`. The final live overlay render before
commit must be 100% point-identical to that authoritative catch-up compile in
shaped glyph sequence, `ax`/`ay`/`dx`/`dy` positions, and outline point
structure across all edit types (outlines, sidebearings with `HVAR` and
cascading metrics keys, anchors and automatic composites, and LTR/RTL group
kerning), so commit produces zero visual jump. Both mouse drags and keyboard
bursts must share the exact same atomic overlay pipeline and single-frame
presentation contract.

That closure returns two dependent sets that must stay distinct:

- `recomposeTargets` — drawings whose stored model must change (automatic composition rebuild and/or metrics-key inheritance, including outline edits that move a keyed glyph’s visual edge). Only these, plus the directly edited source drawings, may be written into the authoritative Yjs packet as drawing snapshots.
- `invalidateTargets` — drawings that only need worker/canvas/overview refresh because they draw an edited source (including manual composites). Manual composites keep their stored transforms and width; live base geometry may shift inside them. These targets must be stamped as `workerReplayTargets` metadata on the Yjs packet and must not be cascade-written as model snapshots.
- `allTargets` — source ∪ recompose ∪ invalidate. Stamp this as `workerReplayTargets` so local and remote peers refresh the same compile/cache closure. Replay targets remain part of the Yjs packet metadata; they are not re-derived on receive.

After a live drag has already applied derived automatic-composite / metrics-key state, commit must still include those dependents in `changedDrawingTargets` even when a final rebuild/metrics pass is a no-op. Post-commit model refresh may only reload drawings that the packet actually wrote into Yjs; reloading wider invalidate-only replay targets from stale Yjs state must not clobber the live-updated object model.

Bridge finalizer fallback must infer edit kinds from the buffered operations (width → sidebearing, anchors → anchor, etc.) and must never expand cascade writes with a universal outline+anchor+sidebearing+component hammer. Multi-target `workerReplayTargets` without any drawing-snapshot write are incomplete and must not bypass the finalizer.

Structural edits (connect, split, open, close path, add point, slide-point) go through `commitStructuralOutlineChange()` → the same outline `computeDrawingRecompositionClosure({ scope: 'all' })` + `_syncCurrentGlyphToYDoc` producer as point-drag / keyboard outline, so packets stamp full `workerReplayTargets` (source ∪ recompose ∪ invalidate).

All committed interactive edits enter the pipeline in `_syncCurrentGlyphToYDoc()`, which sends results to the Yjs bridge. Exceptions are undo, redo, and remote edits, as these are already finalzed Yjs packets.

`_syncCurrentGlyphToYDoc()` forwards to the Yjs bridge, which applies the operation to its Y.Doc, from which the binary Yjs diffs are created.

Here, undo, redo, and remote Yjs packets converge with forward GUI edits to be processed at `_emitLocalUpdate`.

## Axes and Stations

### Adding an axis

**+ Axis** in Font info opens the Add axis dialog. It adds the axis and, optionally, a copy of each existing station along it, as one undo step. Nothing is written until the user confirms.

- The existing stations stay where they are and get the new axis coordinate they sit at. Copies are placed below, above, or on both sides of them, each at its own position. Any subset of stations may be copied.
- Copies duplicate their source station record (metrics always; kerning and guides optionally) and every drawing that belongs to it: the default drawing becomes the copy’s default drawing, associated drawings get derived IDs, background drawings are copied with their foreground and both reciprocal `background_layer_id` links point at the copies. Intermediate (brace) drawings are copied at the copy’s position when requested. Existing intermediate drawings always get the existing stations' coordinate on the new axis, so they stay put if a copy becomes the default station.
- The axis default decides the default station. It is the existing default station unless the user picks one of its copies. Axis min, default and max are userspace values. The dialog always writes an axis `map` with one entry per station position (Font info reads designspace coordinates from it); it is the identity unless the user sets separate userspace values.
- The worker writes the core document once (axes, stations, instances) and each glyph’s new and adjusted drawings in a single transaction per glyph, through the same multi-document commit as Add station. Copying is exact; drawings are not interpolated.
- Copying stations is subject to the station topology gate, like Add station. When it is closed (for example a partly downloaded cloud font), only **Add axis without stations** is available, which writes the axis and the existing stations' coordinate without touching glyphs.

### Writing-script metrics

A station metric can apply to one writing script only, like a metric with a script filter in Glyphs. Babelfont stores it under a key such as `xHeight (filter script == "cyrillic")`, and its zone under the same key plus ` overshoot`. Glyphs files round-trip both; the compiler ignores them.

- The glyph editor draws, for each glyph, the metrics of its writing script: a scoped metric replaces the unscoped metric of the same type and its zone. The script is the glyph’s own Glyphs `script` if set, else its Glyph Data script mapped to the Glyphs name (`Tibetan` → `tibet`, `Hiragana` and `Katakana` → `kana`, and so on).
- Metrics scoped to another script, and metrics with any filter other than a plain script test (such as `case == 3`), are never drawn.
- Font info lists them per writing script under the station’s **Writing-script metrics**. Adding a script starts it with the station’s x-height; removing it removes all of its keys in one undo step.

## Glyphs

### Combining glyph filters

The glyph overview’s filter sidebar can have several filters active at once. A plain click selects only the clicked filter. Shift-click, Cmd-click and Ctrl-click add the filter to the selection, or remove it when it is already selected; there is no range selection. **All Glyphs** never combines: clicking it selects only it, adding another filter replaces it, and removing the last filter selects it again. The selection is saved per window as a list of filter ids in click order.

Filters combine by top-level sidebar section. Filters in the **Categories** section, and those in **Writing Scripts**, show glyphs that match any filter of their section (Letters and Marks show both). Every other filter, user filters included, has to match too (Letters and **Auto QA Issues** show letters with Auto QA warnings). The filter clicked last owns the group legend and the tile colors. The legend, also in the filter editor, lists groups in the filter’s `GROUP_ORDER` first (`group_order` on filter plugins), then all others by name, with numbers compared by value. Selecting legend groups narrows that filter’s glyphs (any selected group matches) before the filters combine. Sidebar counts are counts in the whole font, not in the current selection. The overview counts the filters after its first render of a newly opened font (`fontReady`). If an open never gets there, the filter manager counts them itself 3 seconds after the new font model is installed (`fontModelReady`), unless a count has run since the font loaded.

**Categories** is one flat list of built-in filters that combine the 30 Unicode general categories into the groups type designers work with, in this order:

| Category | Unicode general categories |
| --- | --- |
| Letters | Lu, Lt, Ll, Lo |
| Modifiers | Lm, Sk |
| Marks | Mn, Mc, Me |
| Figures | Nd, Nl, No |
| Punctuation | Pc, Pd, Ps, Pe, Pi, Pf, Po |
| Symbols | Sm, Sc, So, Co |
| Spaces & Controls | Zs, Zl, Zp, Cc, Cf, Cs, Cn |
| No Category | none in glyph data |

Every general category is in exactly one group. Filter plugins can set `sort_order` to come first in their folder in that order; the others follow by name. A glyph’s category is `glyph.glyphData.general_category`, so `a.sc` is in Letters with `a`. Glyphs that glyph data doesn’t know, such as many Arabic dot marks and ligatures, `.notdef` and unencoded glyphs with unknown names, have no `glyphData` and are in **No Category**. Category filters set `unicode_categories`, so the editor matches them in JavaScript against the same bundled glyph data catalog instead of calling Python for every glyph; one lookup per glyph is shared by all category filters until the font changes. Python reads of `glyph.glyphData` convert each catalog record to a dict once and return copies. A full filter run waits for the glyph data catalog to load, so no glyph lands in No Category only because the catalog was still loading; All Glyphs doesn’t wait. When a glyph’s code point changes, the glyphs named after it (`a.sc`, `a.ss01`) are checked again too. Category filters set `hide_when_empty`: a filter plugin with that attribute is left out of the sidebar until it is counted and while it matches no glyphs, unless it is active or has an error. A folder whose filters are all hidden that way is hidden too; folders without filters, such as empty user folders, stay. The Encoded Characters and Unencoded Glyphs filters are under **Basic → Encoding**.

**Writing Scripts** has one built-in filter per Unicode writing script in the glyph data catalog (172), sorted by name, then **Common** and **No Writing Script**. A writing script filter is hidden while no glyph of the font has that writing script as its own Script (or name suffix), even when it shares glyphs through extensions; so a Latin and Arabic font doesn’t list Thaana or Syriac only because they use the Arabic digits and marks. A glyph’s writing scripts are its Unicode `Script_Extensions` (`glyph.glyphData.script_extensions`, ISO 15924 codes), or its `Script` when it has none. The Unicode Block is not used: one writing script spans several blocks, and blocks hold characters other writing scripts use. So **Arabic** shows Arabic letters, Arabic-Indic digits and Arabic modifier letters (Script Arabic), and also fatha and the other marks, the Arabic comma and tatweel, which are Inherited or Common with Arabic in their extensions. **Common** holds Common and Inherited characters without extensions, such as space, 0–9 and U+200D. Glyphs without `glyphData` take the writing script of their name suffix (`lam_alef-ar`, `dotabove-ar`): a suffix counts when at least 90% of the catalog’s glyph names with that suffix share one writing script other than Common or Inherited. The rest are in **No Writing Script**. Writing script filters set `unicode_scripts` (names and codes), so the editor matches them in JavaScript with the same shared per-glyph lookup as the category filters. Combined with **Categories**, **Arabic** and **Figures** show the Arabic digits. When many filters hide while empty, counting one updates only its own sidebar entry and the folders around it.

### User glyph filters

User filters are Python files in the Settings Folder's `Filters/` folder. Without a Settings Folder, they are kept in the browser's private storage under the same paths (such as the filter the tour creates); User Filters then lists them above the folder setup hint, and they run, open, rename and delete as usual. **New filter** (`+`) also works without a Settings Folder and keeps the new filter in the browser; **New Folder** and refresh need a Settings Folder. A filter's description is its module docstring; new filters start with an empty one. `EVENT_TYPES` may be empty (`[]`, `()` or `set()`) for a filter that only reads glyph names; such a filter is re-checked only when glyphs are added, renamed or removed, and the filter editor says so in its footer. Filters can be sorted into folders and subfolders (two levels, `Filters/Folder/Subfolder`): the folder button in the User Filters title creates a top-level folder, and a folder's context menu offers **New Subfolder…** and **Delete Folder…**. Empty folders are shown. Deleting a folder that holds filters, subfolders or other files first says what it contains and asks. Filters move between folders, and back to the top level, by drag and drop within User Filters; when the destination already has a filter with the same name (ignoring case), it asks before replacing it. A moved filter keeps its chat and, when active, stays active. Renaming rejects a name that another `.py` file in the same folder already has, ignoring case (macOS and Windows file systems do), and the characters `/ \ : * ? " < > |`. A dry run of unsaved filter code uses the same Python path and timeout as a saved filter and never changes the active filter, the cached results or the sidebar.

**The filter editor** opens from **New filter** (the `+` in User Filters), **Edit Filter…** in a user filter's context menu, or a double-click on a user filter. **Open in Script Editor** stays. The editor has two modes, remembered between openings:

- **Simple**: one text box for the description, an **Examples** popup with sample descriptions, and **Update filter** (`Cmd/Ctrl+Enter`). Updating writes the user's words into the docstring exactly and sends the filter's chat "The user updated the filter description from “X” to “Y”. Update the underlying Python code." (or "The user described a new filter: …" when there was none). A strip under the text box shows the Assistant's current step and opens the conversation.
- **Expert**: the description (read-only), an Ace editor with the code, and the filter's chat. A chat turn that changes the code without changing the docstring gets one automatic follow-up asking for the description. Code edited by hand is described by the Assistant when switching to Simple or on OK.

Every chat in the app looks the same: messages the editor sends on the user's behalf are labelled "Sent automatically". A small **AI** label with an info popup sits next to **Update filter** and **Send**. While the Assistant works, the description, the code and the chat input are read-only and **Update filter** / **Send** become **Stop**; stopping an update puts the code back and keeps the typed description. The filter chat may edit only the filter document and never the font; it can dry-run the filter with `test_filter_on_font`.

Both modes show the matching glyph count and the groups, and **Show glyphs** shows them in the glyph overview widget with its own Normal/Matrix switch, search and size slider on a line of their own. Clicking a group shows only that group. Errors (name, syntax, `EVENT_TYPES`, `GROUP_ORDER`, `classify_glyph(glyph)`) appear in the footer and disable **OK**.

The editor works on a copy of the filter and of its chat. **OK** waits for a running turn, asks before turning a typed but unsent description into code (**Cancel** there only closes the question), has the Assistant describe hand-edited code, then writes `Filters/<name>.py` (renaming the file if the name changed, or creating it for a new filter, which is then selected) and keeps the chat for the next edit until the tab closes. **Cancel** asks before discarding changes and drops this part of the chat; a new filter that was never saved disappears. Without an AI plan, Simple mode explains that it needs the Assistant, Expert mode is a plain code editor, and saving hand-edited code marks the description "May be out of date".

### Skills

A skill is a plugin package that builds glyphs for the writing scripts its composition provider claims (`claims = {"writing_scripts": [...]}`): the bundled Latin (`space.counterpunch.latin`), Cyrillic (`space.counterpunch.cyrillic`), Greek (`space.counterpunch.greek`), and Arabic (`space.counterpunch.arabic`) skills, with Latin, Cyrillic, and Greek sharing common number/letter feature generators from `space.counterpunch.lcg`. A recipe, its anchors and its names come from the skill that claims the writing script of the character, or of the glyph name for unencoded glyphs. A recipe remembers its skill, so the marks it uses (writing script Inherited) take their anchors from that skill. Characters whose writing script no skill claims are added without a recipe. One skill is active per writing script; with two installed, the bundled one wins and the other one’s feature generators don’t run. In **Manage Character Sets** (formerly **Add Glyphs**), **Choose glyphs from** lists every active skill under **Skills** by the name in its manifest, with its own glyph sets when it has any, and the other character sets under **Glyph sets**. A character set provider may declare filters over its sets (`facets` in `metadata()`, values per set in each tree node’s `facets`). The dialog shows one dropdown per filter under the glyph set search, such as **Writing script** for Hyperglot. Each value shows how many sets match the current search, the search and the filter narrow the list together, and the heading shows “53 of 888” while either is active. The choice is kept per provider while the editor is open.

**Font → Manage Languages…** opens the central language manager for the installed writing-script skills (Latin, Cyrillic, Greek, Arabic). Ticked target languages and the chosen support level (`Letters`, `Everyday text`, `Complete`) are saved in the font (`space.counterpunch.languages` → `targets`), while letter shapes, figure sets, and extras are read back from glyph names, components, italic angle, and stand-in hints. Whenever a chosen language has missing characters (for example, after a language definition update or a deleted glyph), a notification dot appears next to the top-level **Font** menu, the inner **Manage Languages…** menu item, and the affected skill in the dialog sidebar, with a one-click action to add the missing characters. Its **Review changes** dialog shares the font-level **How new composite letters are built** (`space.counterpunch.ccmp` → `composition_output`) preference with **Manage Character Sets**.

### Latin composition and ccmp

Manage Character Sets and Manage Languages ask the writing script’s composition plugin for a Unicode recipe. A new character such as `aDiaeresis-lat` also adds its base and mark when they are missing. Both dialogs share the font-level setting **How new composite letters are built** (`space.counterpunch.ccmp` → `composition_output`), with **On-the-fly Composition (ccmp)** (the default), **Components**, and (in Manage Character Sets) **Empty**, each with an explanation of its mechanics. `ccmp` writes an empty shell and a managed `ccmp` rule in the same undo step. Components writes automatic components. Empty adds the character without components or supporting glyphs. Changing the setting applies only to newly added composite letters and never alters glyphs that already exist, so mixed fonts stay untouched. The glyph overview context menu converts the selection: **Convert to ccmp** for glyphs that have a recipe and are not already ccmp, and **Convert to Components** for glyphs that are ccmp. A disabled item says why, such as “No recipe” or “Already ccmp”. Converting a hand-drawn glyph asks first and names the glyphs whose outlines will be replaced. The managed `ccmp` block is the one marked automatic and owned by `space.counterpunch.ccmp`. Manual `ccmp` code is left alone. Feature generators run on local commits only: every glyph add, delete, or rename, plus the events a generator lists (for `ccmp`, Unicode changes and an explicit `ccmp` intent). Undo restores the stored feature code and does not run the generators again.

The same Latin skill writes `smcp` and `c2sc`. A Latin lowercase letter is substituted to `{name}.sc` when that glyph exists. A Latin uppercase letter follows its Unicode lowercase mapping, and is substituted to that lowercase glyph's `.sc` when both exist. A multi-codepoint lowercase mapping writes nothing. Turning **Automatically Generated** off on a block leaves it untouched. Deleting the `.sc` glyph removes the automatic rules.

**Counterpunch manages automatic features** is a font-level switch (`format_specific['com.counterpunch.automatic-features']`) in the Features panel. A font with no stored value is on only when it already holds generator-stamped blocks. While on, generators run as described above. While off, glyph add, delete, rename, event and setting changes never run generators; only explicit user actions (Add Glyphs ccmp output, Convert to ccmp, Convert to Components, Arabic conversion, manual Regenerate) write features, and their blocks keep the generator stamp. Turning the switch on asks first, then in one undo step removes every block marked automatic (stamped or not) and writes the generated features. An automatic block that defines a class or lookup that the remaining code still uses, and that no generator writes, is kept as it is so the features still compile; the preview lists it as kept. Turning it off changes nothing else. A feature in the list shows `sync_disabled` (grey) when only the source marks it automatic and `sync` (strong accent color) when Counterpunch operates it.

**Convert to Counterpunch** offers Rename glyphs (encoded glyphs take their glyph-data name; suffixed variants and ligatures follow; skills may add `rename_suggestions`), Automatic components, and Automatic OpenType features (the same takeover as the switch). The chosen options run in that order in one undo step.

Two general generators run after the language features. `feature:languagesystems` reads the feature code and writes the `languagesystem` statements those blocks use, including `DFLT dflt` when any system is used. `feature:aalt` references every other feature and updates when a feature block is added or removed.

### Features panel structure

The Features panel adds, deletes, renames and duplicates prefixes, classes and features. The **Prefixes**, **Classes** and **Features** headings have **+** and **−** buttons (**−** acts on the selected item of that section); the item context menu has **Rename…**, **Duplicate** and **Delete…**; a double-click or Enter on the selected item renames it. Each change is one undo step, recorded under the item selected afterwards (the new or renamed item, or the neighbour of a deleted one), so undo in the panel reaches it. The change edits the live font model inside one transaction: class and prefix changes record per key, feature list changes record the list, which the sync document applies by stable feature id. A pending code edit is committed first, to the item it belongs to.

A new prefix or class gets the first free name `prefix1`, `class1`, … and opens for inline rename. Prefix and class names must match the feature-file name grammar (`[A-Za-z_.][A-Za-z0-9_.-]{0,62}`), may not repeat within their section, and a class name has no `@`; an invalid name is shown under the field and cannot be committed. Renaming a class that other code references asks whether to rewrite the whole-word `@name` references (outside comments) in prefixes, other classes and features in the same step. A renamed key moves to the end of its map, in the model and in the sync document.

A new feature is inserted after the selected feature (or at the end) with empty code. Feature code is the block body, so renaming a feature changes only its tag. The tag dialog checks the tag as it is typed: more than 4 characters, an empty tag, or characters other than letters, digits, `_`, `.` and `-` are errors and cannot be committed; a deprecated tag or a lowercase tag outside the OpenType registry is a warning that can be committed (“Add anyway”), with a suggestion when exactly one registered tag is one edit away; a tag with an uppercase letter is a custom feature. A tag already used in the font is never flagged, because a font may have several features with the same tag. The feature list shows an icon on warning and error tags, and the editor header shows the message with **Rename…**.

The code editor is read-only while no item is selected (for example in a new font) and while the selected item is marked automatic. **Automatically Generated** is shown only for code with a Counterpunch generator stamp; turning it off makes the code editable. Code that only the source marks automatic shows a notice with **Keep my code**, which clears the flag and makes the code editable. The flag is read and saved unchanged otherwise. **Mark as automatic for Glyphs** in the context menu sets it on code that has neither the flag nor a stamp. New and duplicated items are never automatic, and a duplicate drops the generator stamp. While Counterpunch manages automatic features, deleting stamped automatic code asks first and offers **Turn Off Automatic** instead, and renaming it clears its automatic flag in the same step.

### Arabic composition and forms

The Arabic skill’s character set (`space.counterpunch.arabic`) has a **Basic Arabic** set: the skill’s encoded skeletons and unencoded supporting glyphs (dotless skeletons, i'jam, lam-alef, and vowel-mark ligatures), plus every other character of Hyperglot’s Standard Arabic with Hyperglot’s levels: its letters (essential), auxiliary letters (recommended), and numerals and punctuation (optional). Unencoded rows have no U+ label. Adding an Arabic letter asks the sample font for a composition recipe and creates the supporting glyphs. Depending on the same Components / ccmp setting, that recipe becomes either composites or managed feature code. Recipes are used only when adding glyphs. Converting between ccmp and components reads the composition already in the font, including a sequence the user changed, and does not apply the recipe again. A letter whose isolated sequence plus the form rules reproduce every position becomes a `ccmp` decomposition. A letter that does not (Farsi yeh is the usual case) keeps positional substitutions in `isol`, `init`, `medi`, and `fina`. The `rlig` block writes lam-alef and vowel-mark ligatures in both typing orders. Converting a selection follows the encoded family root, so `teh-ar.init` converts with `teh-ar`. A positional composite that kerning or an outside feature still uses is kept, and the overview says so. Dots are marks with zero advance. Harakat do not attach to materialized composites, and new glyphs are created empty.

### Auto QA

Auto QA labels likely missing components and missing anchors on an identifiable glyph using a bundled corpus table (per-identity counts from Google Fonts `.babelfont` sources). It is not a neural net and it never writes components or anchors.

Glyph identity is the root name before the first `.`, looked up in the same font, then that root’s first codepoint as `uniXXXX` plus the suffix. Glyphs whose root is missing or unencoded produce no labels. Component refs use the same identity; unkeyed refs are omitted. Anchors stay authored names.

The matcher emits `missing_component` / `missing_anchor` labels when the Wilson 95% lower bound on `k/n` is at least `X` (default 0.85) and `n ≥ n_min` (default 20). Mark-related slots use `n_mark_system` (observations in sources that have a mark system) so dingbat and CJK files do not dilute Latin mark rates. Candidates with Wilson between `softX` (default 0.3) and `X` are kept only when enough peer glyphs in this font that usually have that slot also have it: `M` (default 8) for ordinary slots, `markPeerM` (default 3) for combining-mark components and mark anchors. Uppercase `.case` marks rarely have eight peers (often only ÄËÏÖÜŸ and similar), so the lower mark threshold is required. Mark-system gating suppresses mark-related labels when the open font has no combining marks, accented composites, or combining cmap entries. Role gating suppresses missing-anchor labels on identities that usually have no anchors, and missing-component labels on identities that usually have no keyed components. Within-font gating also suppresses a high-confidence corpus label when those peers omit the slot (decomposed families). Remaining labels sort by confidence descending.

Auto QA also checks contour direction on every glyph, identifiable or not, without the corpus. In Counterpunch every closed contour follows one convention, whatever its curve type (quadratic TrueType or cubic PostScript): outer contours run counter-clockwise and counters run clockwise. TTF import reverses `glyf` contours into this convention, and compiling reverses every contour back for `glyf`, so a contour drawn this way exports correctly. In each foreground drawing (background drawings are skipped), a closed contour’s nesting depth is the number of other closed contours that hold all of its points and enclose a larger area; overlapping strokes are therefore not nested. Even depth must run counter-clockwise, odd depth clockwise, measured on the control polygon. Open contours and contours with zero area are skipped. A glyph with wrong contours gets one `wrong_contour_direction` label that counts the contours and drawings, explains the convention, and names **Reverse path direction** in the path context menu as the fix. It sorts before the corpus labels.

When those labels exist for the current glyph in outline edit mode, the Editing View property panel shows a separate bordered Auto QA widget labeled `QA` that contains a warning icon. With no labels the widget is not shown. Hovering the widget opens a tippy: the contour-direction message and friendly missing-component / missing-anchor messages first, using this font’s glyph names (not `uniXXXX` identities) in `<pre>`, plus a wrong-order hint when a mark-like component precedes a base on a drawing, then a fainter note that the hints come from comparing with similar glyphs in open-source fonts. The note is left out when the only label is the contour-direction one. Auto QA never writes components, anchors or contours.

The same messages are exposed on the font object model as `Glyph.qa`, a read-only list of dicts with `sourceId`, `severity`, `checkId`, `message`, and `messageId`. Built-in Auto QA uses `sourceId` `"auto-qa"` and `checkId` values `wrong_contour_direction`, `missing_component`, `missing_anchor`, and `wrong_component_order`. Plugin checks may append to the same list later. `Glyph.qa` does not write the font. `Glyph.hasQaIssues` is a read-only boolean for the same checks; it stops at the first wrong contour and builds no messages.

The **Auto QA Issues** filter in the glyph overview’s Debugging section shows glyphs whose `hasQaIssues` is true. It subscribes to the `glyph.qa.changed` filter event, which the filter manager emits only when a glyph’s `hasQaIssues` flips. Status is tracked only while a loaded filter subscribes to that event. A full filter run snapshots every glyph without emitting. After each committed batch, glyphs with path, component, anchor, drawing or Unicode changes are rechecked at once. Corpus labels compare a glyph with its peers in the font, so any of those changes except a path-only edit, a glyph created, deleted or renamed, a station change, and the corpus table finishing loading also schedule one recheck of every glyph. That recheck waits until edits pause for 1.5 seconds and runs in the filter work queue.

### Glyph Stack Labels

`glyphStack` serializes the current component-editing path as `rootGlyphName@rootDrawingId>componentIndex:componentGlyphName@componentDrawingId>...`. The root segment has no component-index prefix; every nested segment’s zero-based `componentIndex` identifies the component in the preceding segment’s drawing. A foreground selection always uses that foreground drawing’s persisted ID.

When the root edits a feature variation, its root glyph name is the synthetic editor notation `baseGlyphName.feaVar.N`, where `N` is the zero-based index in the source glyph’s `featureVariations` list. For example, `dollar.feaVar.0@layer-id` denotes the first feature-variation family of source glyph `dollar`. The notation is editor-only stack state: it must never be persisted as a glyph name, drawing value, or Yjs font field.

An unmaterialized background selection is virtual and must use `glyphName@background-<foregroundLayerId>` in its active stack segment. This synthetic token identifies the foreground owner; it is not a raw layer ID and must never be serialized to the font or Yjs as a drawing root. When the first background path or component materializes the sibling, the active segment must be rewritten to `glyphName@<persistedBackgroundLayerId>`, where that ID is the newly created background drawing’s normal persisted ID (typically a UUID), not a `background-`-prefixed value. The materialized drawing carries `is_background: true` and `background_layer_id: <foregroundLayerId>`; rebuilding the stack must preserve every unaffected component segment.

### Feature Variations

Feature-variation families are source glyph views over conditional raw layers. Their order is the order of `Glyph.featureVariations`; the `.feaVar.N` stack suffix selects exactly that family. A root without the suffix selects the base glyph.

In editing mode, only an explicit user action in the feature-variation dropdown or drawing list may add, replace, or remove `.feaVar.N`. Moving an axis slider, reshaping text, automatic drawing matching, interpolation, rendering, or receiving model updates must never switch the root between base and feature-variation families.

All root rendering, exact-drawing fetches, and direct interpolation first resolve `baseGlyphName.feaVar.N` to source glyph `baseGlyphName`. When the suffix is present, they use only the raw layer IDs in `baseGlyphName.featureVariations[N]`; without it they use only the base glyph drawings. Compiled `*.VAR.*` names are binary output identities only. They may recover the source base glyph during edit entry, but must never select a feature-variation family or be stored in `glyphStack`.

### Drawings

#### Background Drawings

Every foreground drawing has a paired background drawing stored as a sibling raw layer. `Glyph.drawings` remains foreground-only; `Drawing.backgroundDrawing` resolves the pair and returns an empty transient background until it receives its first path or component. That first path or component materializes the sibling and reciprocal drawing IDs through the normal incremental Yjs edit path.

Background drawings contain paths and components. They have no anchors, guides, metrics, compatibility, or interpolation behavior of their own. Their foreground drawing supplies the displayed guides and width. A component on a background drawing always paints the drawing at the same station as the background’s partner foreground: resolve through that foreground, then `getMatchingDrawingOnGlyph` on the referenced glyph. Editing a background must remain a normal outline edit; neighbouring glyphs continue to use their normal interpolation.

`cmd`+`shift`+`b` switches between paired foreground and background editing while retaining independent selections. Active background editing is visibly tinted faint yellow, and the Editing View title-bar glyph name shows a small BG badge for that stack segment. Nested component chips entered from a background show an orange warning badge: the nested glyph is a live reference, and editing it alters the referenced main glyph. `cmd`+`alt`+`b` toggles a faint, non-interactive rendering of the paired drawing (paths and component outlines); only while visible do its on-curve nodes become snap candidates. This command is also available in the Editing View’s View menu. Edit-mode metric lines are labelled with short names (`ascender`, `capheight`, `xheight`, `baseline`, `descender`). Nearby or coincident names concatenate (`ascender+hhea+typo`) until zoom gives each line its own label. The View menu’s Show All Metrics option (off by default) also draws the additional OS/2 / hhea / typo metric lines (`HheaAscender`, `HheaDescender`, `TypoAscender`, `TypoDescender`, `WinAscent`, `WinDescent`) fainter than the core metrics lines, and includes those families in the same labels. Non-zero `TypoLineGap` / `HheaLineGap` add a further line under their descender at `descender − gap`, labeled `typolinegap` / `hhealinegap`. Non-zero metric overshoots draw as faint filled bands from each metric line to `line ± overshoot` (behind the strokes); italic-angle overshoot is omitted, and additional-metric overshoots follow Show All Metrics.

`cmd`+`b` copies selected objects to the paired drawing. Paths and components copy directly. Anchors and guides never copy into a background.

#### Editor Title-Bar Tools

The Editing View title bar exposes a Tabs dropdown (directly left of line height, showing the beginning of the active tab’s text, listing saved tabs, and offering New Tab, Duplicate Tab, and Close Tab), line height, point size (with a ruler for optional screen calibration and a `+` button to split the editor column vertically with up to two passive preview panels underneath), and left/center/right alignment left of the sticky tools, which sit left of the View menu so mouse-only users can reach the same outline actions that Cmd/Alt unlock. Each tab stores its text, caret position, paragraph column width and horizontal offset, line height, alignment, zoom/pan viewport, and passive preview split levels and point sizes in the font under a versioned JSON object at `format_specific["com.counterpunch.tabs"]` (mirrored into Glyphs `userData` and UFO `lib.plist` on save), while keeping `format_specific["com.schriftgestalt.Glyphs.displayStrings"]` (`DisplayStrings`) updated with each tab’s lean plain text. Tab metadata writes are cache-neutral and excluded from undo history. The View menu stays available in text mode: Preview Area, Zoom In / Zoom Out / Zoom to Fit, and Scroll Overview to Active Glyph remain active, and outline-only items (Stack Preview, Guidelines, Show Foreground/Background, Show All Metrics, Node Snapping) are shown grayed out. Zoom to Fit is the same two-stage `Cmd/Ctrl+0` as the keyboard shortcut (shown as `⌘0 1-2×`). In text mode the Text tool (T) is always highlighted active and the other tools are unavailable. In edit mode the sticky tools are Select (V), Pen (P), Insert node (I), Convert (C), and Cut (toolbar only, no letter shortcut); T exits edit mode through the same path as Escape and must not insert the letter into the text run. Pen draws new paths; Insert inserts a node on a segment (hover preview is a smooth node on a curve, a corner square on a line); Convert turns a straight segment into a curve; Cut opens a contour at an on-curve node, or inserts a node on a hovered segment and opens the contour there in the same history transaction; Select is the default object-selection tool. Select and Pen are always available in edit mode; Insert when path segments exist; Convert when straight line segments exist; Cut when the drawing has contours. Entering a glyph for editing refreshes Insert, Convert, and Cut through the same availability sync used after structural deletes and undo/redo, as soon as that glyph’s outlines are loaded. Entering edit mode always defaults to Select, even when the drawing has nothing to select. Keyboard activation of a title-bar tool (including pressing a tool’s shortcut when it is already active, exiting to Text with T or Escape, and the Select default on entering edit mode) flashes that tool’s button; mouse clicks on the tools do not.

Holding Cmd or Alt still works as before and temporarily highlights the matching toolbar tool (Cmd → Insert while an add-point preview is shown, otherwise Pen; Alt → Convert only while a straight segment is hovered). When a held shortcut is aimed at the hovered element but cannot act there, the pointer shows a blocked badge: Alt over a curve, Cmd over an on-curve node that cannot be cut (not a selected open end, which continues a path), and Cmd+Alt over an on-curve node that cannot slide along the combined curve. Cmd does not highlight Cut; Cut is invoked from the toolbar. Releasing the modifier restores the sticky-tool highlight. Sticky Pen only draws; sticky Insert only inserts; sticky Convert only converts; sticky Cut only cuts. Cmd continues to combine draw and insert by hover context. While Cut is active, hovering a segment shows the same add-node preview as Insert, and the cut badge follows the pointer. While Cmd is held without Alt and an on-curve node is hovered, the cut badge also follows the pointer. Cmd+Alt does not cut or insert: on a smooth on-curve point between two curves it slides that point along the combined curve, and the slide badge follows the pointer while that point is hovered.

#### Text Mode Selection

In text mode, a click places the caret (including when the pointer is over a glyph). Enter inserts a line break and places the caret on the following line; the text buffer stores real newlines and the URL `text` parameter stores them as the two-character sequence `\n`. Additional lines use the font’s em square (`upm`) as 100% line height, matching CSS `line-height: 1` / InDesign solid leading, scaled by the line-height field in the Editing View title bar (spacing icon). Next to it, point size (type-size icon) shows the on-screen em height in printer points (1 pt = 1/72 in) from canvas zoom and `upm`, using CSS pixels (hi-dpi backing store is already mapped into CSS space). Uncalibrated, 96 CSS px = 1 in. The ruler button opens a modal: measure a 10 cm CSS bar and enter the real length in cm or inches to store a local unit scale; missing calibration fails open to 1. Changing calibration updates the readout without changing zoom. Setting a point size zooms toward the same caret/glyph lock as `Cmd/Ctrl++` / `Cmd/Ctrl+-`. Alignment buttons are left, center, or right relative to the paragraph column (or the longest line when unconstrained; `align` and `lineheight` URL parameters; omitted at defaults 100 and left). In text mode, two circular paragraph-width slider handles sit slightly above the top left and top right edges of each non-empty paragraph. When a paragraph’s top scrolls above the visible canvas, its handles slide down inside the same top viewport margin frame that glyph sidebearing handles use at the bottom, stopping at the bottom of that paragraph. Dragging either handle resizes the paragraph column from that side with no fixed horizontal origin — dragging the left handle pins the right edge and moves the left edge, dragging the right handle pins the left edge and moves the right edge — reflowing all paragraphs live into the column (preserving LTR and RTL/BiDi visual order). Double-clicking a paragraph-width handle clears the explicit width back to auto. While a glyph is being edited, vertical metrics lines, sidebearing bars, background-drawing tint, and kerning overlays follow that glyph’s line baseline. Click-drag selects a character range like a standard text editor; Shift-click extends the selection from the existing anchor (or caret). Clicks and drag starts far left or right of the run snap to the nearest end. Caret placement and selection also hit within a generous vertical margin above and below each line; the I-beam cursor appears only inside that band (full canvas width), and the normal arrow pointer appears outside it. Clicking outside that band clears any text selection. While the Editing View is not the focused view, the text-selection background is drawn monochrome instead of the active blue highlight. Double-clicking a glyph enters edit mode. Empty glyphs (no drawable outlines or components) still offer that double-click path: their hit target is the full advance width between the highest and lowest visible vertical metrics, with the glyph name label shown under the baseline on hover (not derived from outline bounds). Space-drag pans; it does not start a text selection. Typing pans just enough to keep the caret in view, including after Enter when the new line would otherwise sit outside the viewport. Backspace pans the last two glyphs beside the caret into view when the caret is closer to the viewport edge than those two glyphs’ combined advance, capped at one-fifth of the viewport width so unusually wide glyphs do not yank the view. On font open, after URL/state restore has applied the text buffer (including `?text=`), the canvas zooms to fit that rendered run using the current station’s vertical metrics; if the buffer is empty, it centers the caret instead.

#### Drawing New Outlines

Pressing the `cmd` key and hovering the mouse over clear glyph space (not over existing outlines) will draw new paths point by point. The Pen title-bar tool (P) is the sticky equivalent without holding Cmd. Once a new path drawing is in progress (hovering line visible from last selected node to mouse pointer with `cmd` key pressed or Pen active), prioritize extending the new path over adding nodes to existing paths when hovering over existing paths segments (but not open end points, see below). While `cmd` is pressed for drawing (or Pen is active), prioritize drawing new points over hitting neighbouring glyphs as well, so drawing may continue outside the active glyph’s width. In that state, neighbouring glyphs must not be treated as hovered visually either. When closing a newly drawn path on its first point, preserve every explicitly drawn corner; only merge the endpoints into one node when the open path's start and end already sit on the same coordinates.

Selecting either end point of an open path while pressing the `cmd` key will continue the drawing from the selected point. When a line is drawn from a selected node onto an open path’s end node, the path will be closed (if it's the same path) or connected (if it's a different open path).

#### Editing Existing Outlines

A point triplet is defined as a middle on-curve point with off-curve points on both sides. All three nodes are enforced to be aligned if the on-curve point is set to smooth, otherwise the off-curve points of the triplet may be moved freely.

Holding the shift key before or after selecting and moving an off-curve point of a smooth point triplet will restrict the triplet's direction to horizontal/vertical direction, rotated around the on-curve point.

Holding the `alt` key before or after selecting and moving a smooth on-curve point will keep its two off-curve points fixed in place and restrict the on-curve point to sliding on the straight line between those two off-curve points. Lifting the `alt` key while still dragging returns to free movement and lets the off-curve points follow again. Pressing the `alt` key again while still dragging freezes the off-curve points at their current positions and again restricts the on-curve point to the line between them.

Holding the `alt` key before or after selecting and moving a non-smooth on-curve point keeps its adjacent off-curve points fixed in place while the on-curve point moves freely. This includes nodes with a curve on only one side. Lifting the `alt` key while still dragging lets the off-curve points follow again.

Holding the `alt` key before or after selecting and moving an off-curve point that’s not connected to a smooth point will keep the movement restricted to its original direction from the on-curve point. Lifting the `alt` key while still dragging allows free movement, but pressing the `alt` key again while still dragging return to the original direction, not the direction at the moment of re-pressing the `alt` key.

Double clicking an on-curve point of a triplet will toggle the smoothness state. Turning a non-smooth on-curve point of a triplet to smooth will align both off-curve points in a straight line around the on-curve point, with their direction being the average of the previous off-curve points’ directions. Turning a non-smooth on-curve point of a triplet when one of the two lines is in perfect horizontal or vertical direction will also align the other off-curve point’s direction to horizontal or vertical. If the two off-curve directions previously differed by more than 10 degrees but, after that smooth-toggle alignment, the aligned triplet lies within 10 degrees of horizontal or vertical, snap it fully to that axis.

Clicking a path segment (the middle of the segment, not the end-zone that counts as a node hover) selects that segment’s two on-curve nodes. Double-clicking a segment selects every node on that contour. Shift-clicking a segment toggles it in the current selection: if a neighboring segment is already selected, only the unshared end node is added or removed; if the segment sits between two selected neighbors, both of its nodes are added or removed while each neighbor’s far node stays selected. Only Shift adds to or removes from object selection; `cmd`/`ctrl` is reserved for pointer tool gestures (draw, insert, cut).

A node can be smooth with a curve segment only on one of its sides. In that case, the direction (angle) of the off-curve point is bound by the direction of the straight line segment on the other side of the smooth on-curve point, and the off-curve point's direction must be adjusted when either point of the straight line segment moves.
If a smooth triplet loses a curve on one side by off-curve point deletion, the on-curve point must be kept smooth if the remaining on-curve point's direction matches the straight line segment's direction on the other side of the off-curve point (with a small angle error margin), otherwise be set to not smooth.
Similar to editing a smooth on-curve point of a triplet, holding the `alt` key before or after selecting and moving a smooth on-curve point with a curve only one one one side will keep the off-curve point in place and move the smooth on-curve point on the fixed axis between the off-curve point and the line segment's opposite point.
Open path end points can never be smooth.

Clicking on an on-curve point with `cmd` key pressed will cut the path open at that point by duplicating the point in the same location and making it the path’s new start and end point. In case that point was a smooth on-curve point, both new points must be set to not smooth. While the `cmd` key is pressed and such a node is hovered, the mouse pointer must become a crosshair and the cut tool badge must appear next to the pointer. The Cut title-bar tool performs the same node cut without holding Cmd, and when a segment is clicked it first inserts a node at the hover point and then cuts there in one transaction. Cutting the same path open again in another point will separate the path into two separate paths. Immediately after such a cut, do not show the path-drawing preview line yet; only show it after the user has released and pressed the `cmd` key again while the selected on-curve point is still selected. Once that path-drawing preview line is shown, hide it again while the user hovers a different non-endpoint node with the `cmd` key still pressed. If the hovered node is an open-path end node, keep the line visible and prioritize closing or connecting the path.

Holding `cmd`/`ctrl`+`alt`/`option` and dragging a smooth on-curve point that sits between two curve segments joins those segments with a shape-preserving cubic fit (the same `delete_keeping_shape` join used when deleting that node), then re-inserts a node on the combined curve near the pointer so the point slides along the outline while handle directions update.

Dragging an open path’s end node onto another end node of an open path (regardless of path direction and whether or not it’s the same path or a different open path) will connect or close the path and combine the two nodes into one. This must work during any point dragging, even while dragging several selected nodes at once or during one and the same dragging process after an end point got lifted from the other end point's position and returned to it, which signals intent to close the contour. If it so happens that after connecting or closing a path this way two other end nodes also sit on top of each other, connect those as well, and save all path changes in the same history transaction.

If the new combined node is a triplet with two off-curve points and the two off-curve points and the on-curve point are in a straight line (with a small error margin), or the end points sits in a straight line between a straight line segment and an off-curve point on the other side (with a small error margin), set the on-curve point to smooth after connecting it.

Two nodes with identical positions must be underlined with a red circle as notification, regardless of whether they belong to the same path or separate paths.

All operations must wrap around the start/end point of a closed path as if the point was nothing special at all.

#### Node Snapping

Node snapping is off by default and can be enabled from the Editing View's View menu. When enabled, dragging existing points as well as drawing new points (not inserting new nodes into existing segments) snaps horizontally and/or vertically to on-curve points of the active glyph, on-curve points of both neighbouring glyphs, an extra phantom point on the dragged point’s original position, vertical metrics lines, and the glyph edge. Orange snap markers and alignment lines are drawn fainter than the rest of the outline chrome. Open contour ends are not axis-alignment candidates. They always show a red close/join bullseye: both ends of other open contours, and the start of the contour being drawn when that start is hovered. The node just placed (the live drawing tip) is not an end target. The snap distance is configurable in `settings.ts`.

#### Sidebearing Keys

Drawing sidebearings can be linked to other glyphs’ sidebearings by curated keys such as `=n`or arithmetics like `=a+10` or fixed values `=50` etc.

In detail:

- `=n` inherits that sidebearing glyph-wide from the same-side sidebearing of glyph `n`
- `=n+10` or `=n*1.5*` does the same, but adds arithmetics
- `=50` sets sidebearings glyph-wide to an exact value of `50`
- exceptions can be made that are local to just one drawing of a glyph when the key starts with another `=`, so `==n`, `==n+10`, or `==50` etc, while the other drawings of the same glyph may have a glyph-wide key or no key at all.

Since sidebearings are not supposed to change when a user edits anything on a drawing with inherited linked sidebearings, the sidebearings will be kept up-to-date if the glyph’s left-most or right-most nodes or component bounding boxes are responsible for left or right side drawing bounding box changes. This applies equally to path node drags, component drags, and mixed drawings containing both paths and components.

During edits from mouse-dragging, the width of the active glyph in the `harfrust` shaping buffer must be updated live and without any lag by adjusting all occurrences of its advance width in the shaping buffer and immediately redrawing, while scheduling repeated editing font compilations as during outline edits so that the GPOS table can update.

Simultaneously, once a glyph’s sidebearing changes, all downstream glyphs who inherit the active glyph’s sidebearings must be updated as well. This includes both glyphs that inherit sidebearings explicitly through sidebearing keys and glyphs whose metrics depend implicitly on the glyph through automatic alignment of component-only composite drawings. Only update if the value actually changed in the end. Don’t propagate no-ops.

Group any sidebearing changes of sidebearing inheritance in one history transaction and Yjs message. When a structural path operation triggers keyed realignment, keep the path operation itself and all resulting width changes of the active glyph and downstream dependent glyphs in that same single history transaction and Yjs message.

Update canvas panning: When sidebearings of the active glyph change via explicit sidebearing edits, such as the dedicated sidebearing handles on canvas or the property panel text fields, preserve the active glyph drawing’s visual bounding-box center on screen during the forward repaint and the matching undo and redo repaints. Width adjustments, downstream metrics-key propagation, live advance refreshes, and this canvas anchoring must happen during one single animation frame so that no jiggle is visible on screen. Mouse sidebearing drag coalesces pointer samples into that one frame (mutate → pointer rebase → paint). Live preview compiles during an interactive sidebearing session may swap outline font bytes but must not reshape the text run or issue an independent compile repaint; the interaction frame owns paint. After an outline-only preview blob swap, reapply live advances by restoring the session-start shaped advances plus cumulative model-width deltas for recomposed glyphs — never by retargeting shaped `ax` toward absolute `drawing.width` through kern-contaminated intrinsic caches, which would drop pair kerning for the rest of the drag. The sidebearing session flag stays active through mouseup drain, final refresh, and Yjs commit, and mouseup then clears the worker preview overlay before the next drag. Keyboard sidebearing nudges use the same one-frame contract, and any mid-burst preview blob swap must re-apply live advances and the stashed bbox-center anchor before paint. The canvas advance overlay (`activeSidebearingDragLayout` and live sidebearing session baselines) is valid only while a live sidebearing interaction is active (handle drag or keyboard burst). Immediate property-panel commits and every idle committed Yjs packet (local, remote, undo, redo) drop that overlay through the shared committed-change funnel so a later paint or history replay cannot keep a stale advance.

When sidebearing changes are caused by keyed realignment during outline or component dragging, anchor the opposite edge of the active glyph drawing on screen: If the RSB changes, anchor the canvas to the left edge of the glyph. If the LSB changes, anchor the canvas to the right edge of the glyph. That opposite-edge lock is the live drag rule and the idle committed-packet rule (local, remote, undo, redo) whenever the packet stamps `visualAnchorSide` `left` for an outline or component move. Reserve bbox-center anchoring for explicit sidebearing edits and for structural outline operations whose keyed realignment is applied only after the structure change is complete, such as inserting or deleting points, deleting whole paths, converting a straight segment to a curve, and opening or closing paths. Idle committed packets (local, remote, undo, redo) use that bbox-center lock only for explicit sidebearing edits (`Set LSB` / `Set RSB` / `Set sidebearing`, handle drag, keyboard sidebearing). Outline and component move commits that only change RSB keep the glyph-origin idle lock (the left edge). Live advance patches into the shaped text run are only for interactive preview frames where reshape is forbidden (sidebearing drag/keyboard and outline/component drag with keyed metrics). Structural commits and their undo/redo stamp a full editing compile and must not live-patch advances before that reshape — doing so briefly drops pair kerning. Keep the bbox-center anchor on structural finalize; leave spacing to the authoritative reshape.

When a sidebearing changes, update the sidebearings of all inheriting downstream glyphs both in the object model as well as their advance widths in the `harfrust` shaping buffer before repainting the canvas. This downstream propagation must include both explicit metrics-key inheritance and implicit automatic-alignment dependencies. When downstream glyphs that appear **before** the active glyph in the shaping buffer also change width, the viewport anchoring must account for those preceding-advance shifts as part of the same repaint so the active glyph remains visually stationary at its intended anchor point.

When a text-mode kerning value edit reshapes the text run (kerning-only compile, matching undo/redo, and the deferred full compile after that edit), keep the kerning pan anchor screen-stationary by adjusting `panX`: capture the pair's anchored glyph visual X (`firstCluster.x + dx`) immediately before reshape and re-apply to that same cluster after (LTR: glyph left of the pair; RTL: glyph right of the caret) so the caret is free to move on screen with the kerning. For LTR, the caret stays at the between-glyph edge (`second.x`): the left side of the kerning overlay for negative values and the right side for positive values. For RTL, the caret stays at the between-glyph edge (second cluster's right edge): the right side of the overlay for negative values and the left side for positive values, so decreasing kerning moves the caret rightward as the left glyph approaches the anchored right glyph. While waiting for that reshape, the active kerning overlay band and bottom marker must also grow and shrink from the current caret X (not from the opposite glyph edge). Live preview: LTR adjusts the first glyph's advance; RTL shifts every glyph visually left of the caret via `dx` (`dx -= delta`) so everything visually right of the caret stays put. Alt+Arrow nudges: Left decreases, Right increases (LTR and RTL).

After every reshape, pairs that include at least one explicit `/glyphname` token must also receive object-model kerning in shaped `ax` (`harfrust` never sees those pairs). Use the same glyph-vs-class preference as text-mode overlays, reading `station.kerning` or `station.kerning_rtl` from the selected exact station. Apply the value to the visually-left glyph of the adjacency (LTR First, RTL Second). Pure text–text pairs must not get a second model pass on top of GPOS. Apply this after seeding intrinsic advances so kerning is not baked into sidebearing baselines, then rebuild the cluster map.

Text-mode kerning edits (Alt+Arrow nudges, arrow-adjusted field input, and dragging the kerning handle) write the font model and request the `kerning-only` compile at every tick, so the text run and every linked window show each step at once. The kerning handle is a circle on the text caret near its bottom, drawn and picked like the sidebearing handles: it sits at the lowest vertical metric of the station and stays inside `getCanvasContentFrame()` when the view is zoomed in, so it is never out of reach. It is offered whenever the caret sits between two glyphs of an exact station. Dragging it sideways makes the handle follow the pointer (the value grows to the right in LTR and to the left in RTL, in whole units, pointer travel divided by the zoom). One kerning write waits for its `kerning-only` compile (300 ms at most), and writes are at least `LINKED_LIVE_PACE_MS` (100 ms) apart, because every write is a commit that linked windows apply and compile. A kerning compile takes about that long, so a drag and a held key write about as often as the text can compile, and the text run and the linked windows show every write. Nudges that arrive while a write compiles add up, and a drag sends its latest value. The handle itself follows the pointer at once. Ticks of one pair, station and direction are one edit burst (see “Edit bursts”). Other identical pairs in the text run update with each reshape. Keep editing during the compile gap: do not disable kerning, and do not abort WASM. Rapid committed kerning packets cancel and re-arm the deferred full compile timer and supersede in-flight compile results by `compileRequestVersion`.

**Edit bursts.** A continuous gesture is one history item and one cloud send, however many ticks it makes. Key repeats of a kerning pair and of arrow-adjusted property fields (anchor, guide, component transform, sidebearing, overview sidebearing, kerning table cells) run as ticks of a burst keyed by what they edit. Every tick is committed at once, so the worker, the UI and the linked windows follow each one, but all ticks share one history item. The burst ends after `KEYBOARD_PREVIEW_COMMIT_DEBOUNCE` without a tick (or after `EDIT_BURST_MAX_MS` at the latest); the next tick starts a new history item. Cloud-bound packets are the exception to “at once”: the engine keeps them while the burst is open and hands the cloud listeners (the socket adapters and the glyph HTTP publish) one packet per document, merged, when it ends, so the room sees one outbox row and one frame. Edits that are not in a burst are rate limited the same way: a commit that follows another within `CLOUD_SEND_MIN_GAP_MS` waits and goes out with the commits behind it `CLOUD_SEND_TRAILING_MS` later, while an isolated edit is never delayed. Nothing overtakes a held packet; an unrelated edit flushes the burst first, and undo or redo ends every open burst, so the next tick starts a new history item. Packets that a linked window makes in a burst reach main with their burst key, and main relays them to the room merged in the same way. Held packets count as unsynced changes. In development builds the History view shows a pen on the row of a burst while ticks go out (flashing at each tick; a gesture that has not committed yet has a provisional “Editing…” row) and a check, which stays, once the burst is final and sent.

**Live previews in linked windows.** Outline, anchor, component and sidebearing nudges and drags commit once at the end, so linked windows would see nothing before that. While such a gesture stages its drawings in the worker, the editing window also posts them, and a linked window follows the same steps without recording a change: it shows the editing window’s drawings in its model and repaints, then stages the worker overlay and requests the live compile with the same context. The editing window is not paced: it draws the drawing under the pointer at every pointer step and compiles as often as it can. Posts to linked windows are paced at `LINKED_LIVE_PACE_MS` (100 ms), latest state only, because each one costs the linked window a compile and a reshape on the main thread the windows share. Pointer moves on the canvas go through `LatestSamplePump`, which keeps only the latest position and leaves the main thread free for half as long as the last move took to handle, so compile results and linked-window messages keep arriving while the pointer moves. The commit that follows replaces all of it; a commit that touches other drawings (another glyph, a collaborator) leaves the preview in place. If the gesture ends without a commit or the editing window closes, the linked window puts its drawings back from the document, and as a last resort after 30 seconds without news. A linked window in a drag or keyboard burst of its own ignores previews. Collaborators in other browsers get the commit only.

The editor property panel overlays the bottom of the glyph canvas and does not share layout height with the drawing surface, so rebuilding the panel does not resize the canvas bitmap. Showing, hiding, or resizing that overlay does not change pan or zoom. Other UI resizes of the editor cutout keep a focus point at the same relative position in `getCanvasContentFrame()`: the drawn text caret's vertical center in text mode, or the active glyph bbox center in edit mode. `Cmd/Ctrl++` / `Cmd/Ctrl+-` zoom toward that same point. `Cmd/Ctrl+0` is two-stage: in edit mode the first press frames the active glyph with extra margin (max 250%); a second press with unchanged pan/zoom goes to 25% and pans the line's vertical center to the viewport center. In text mode the first press is that 25% line overview; the second fits and centers the whole run (min 2.5%, max 15%). If that edit-mode glyph is outside the inset, the lock uses another point in the text run that is visible. The glyph canvas bitmap fills the window behind the app chrome; chrome keeps a cutout over the Editor drawing slot. Zoom-to-fit, glyph framing, keep-in-view pans, stack-preview framing, sidebearing-handle clamping, and clipping of measurement crosshairs and outline guides use `getCanvasContentFrame()`, which subtracts chrome (and the overlay panel) from that full-window bitmap. Pointer mapping still uses the full canvas. Holding Space for preview swaps chrome and compiled fill in one paint, according to Editing View → View → Preview Area (Small, the default, keeps chrome visible and draws the dotted rectangle on `#view-editor` minus the overlay property panel; Medium hides the editor title bar, sidebar, property panel, and any open lower preview split panels, keeping the focused view border, with the rectangle on the canvas drawing slot; Full hides the toolbar and entire app shell with the rectangle on the canvas drawing slot).

The editor’s middle canvas column (`#glyph-canvas-container`) can be split vertically into up to three stacked panels via the `+` button next to the ruler in the title-bar point size widget (and a `+` button in the first preview panel’s top-right point size widget; the second preview panel has `×` only). The primary top panel holds the editable canvas and its overlay property panel; the one or two lower panels are passive preview canvases rendered from the same shaped text run and live outlines without edit chrome or double-click-to-edit. Each lower panel reuses the point size widget in its top-right corner for independent zoom and pans the shared font-space center across all open panels so the panel directly above it stays centered inside a subtle tinted viewport frame with the same dashed border as the Space preview guide. Closing the middle preview panel while the bottom panel is open promotes the bottom panel’s point size into the middle slot. Medium and Full Space preview hide the lower preview panels and their dividers along with editor chrome. In text mode, Space preview does not draw kerning overlay bands or pair markers. Medium and Full punch chrome pointer events through in that same paint so the canvas is pannable immediately. The drawing-slot rectangle is `getCanvasContentFrame()` (chrome cutout minus the property panel). Releasing Space restores chrome in one paint. Overview keeps a sibling bottom bar. The editor property panel uses one shared kerning-group chip widget in text mode (First/Second of the pair at the caret), in outline edit view (LKG/RKG of the current glyph), and in the glyph overview property panel (LKG/RKG of the selected glyphs). Left/LSB groups use the orange Second accent; right/RSB groups use the blue First accent. In RTL text mode those two accents swap so First remains LSB, and the labels become First (LKG) and Second (RKG). LTR labels are First (RKG) and Second (LKG). Edit view and Overview show only group chips, not the glyph name. Overview lays out LKG, LSB, Name, Unicode, RSB, RKG. A placeholder chip with `+` stands in when at least one selected glyph has no group on that side; a group chip appears for each distinct group in the selection. The `+` tooltip says only empty fields will be filled when some selected glyphs already have a group. Clicking an existing group chip, or entering that group name via `+`, assigns it only to glyphs that still have no group. A glyph may belong to one kerning group per side.

##### Tests

**Test 1: Unkeyed Sidebearing Edits**

For glyphs with no sidebearing keys, test that sidebearing edits via the handle by mouse, via the handle by keyboard, and via the property panel text fields keep the active glyph drawing’s visual bounding-box center anchored on screen. Test a matrix of all edit input types and both sides.

**Test 2: Keyed Sidebearing Edits**

For glyphs with any of the defined sidebearing keys, test that sidebearing handle edits keep the active glyph drawing’s visual bounding-box center anchored on screen while cascading metrics-key recompositions refresh dependent metrics and advances.
For outline or component drags, test that keyed realignment anchors the opposite glyph edge visually on the canvas. LSB changes anchor the right drawing edge visually on screen, and RSB changes anchor the left drawing edge visually on screen.
Test structural outline operations that trigger keyed realignment after the structure edit separately, and ensure those preserve the active glyph drawing’s visual bounding-box center on screen.

**Test 3: Selected Glyph Anchoring**

When a live advance refresh changes one or more glyphs before the active glyph in the text run, test that the appropriate active glyph anchor remains screen-stationary through the matching `panX` compensation. When no changed glyph precedes the active glyph, test that no preceding-advance compensation is applied.

**Instructions for all sidebearing tests**

Ensure that undo and redo of the same explicit sidebearing edits restore the complete downstream closure before refreshing advances or repainting: explicit metrics-key inheritors and implicit automatic-alignment component dependents must be present in the authoritative incremental Yjs replay and in every model, worker-cache, and receiver update. Preserve the active glyph drawing’s visual bounding-box center on screen just as the forward edit does. Capture the active bbox anchor before the history operation, then restore it after downstream model and advance refresh and before repaint.
Ensure that ongoing mouse drags that take a break are not committing data to the history items such that an undo restores an already altered state. Undos must restore each state cleanly.

#### Anchors

Pasting anchors that already exist in the drawing will update the anchor position for the active drawing.

#### Clipboard Paste

The editor pastes outline clipboard data in this order of preference:

1. **Counterpunch JSON** — from `application/x-counterpunch-clipboard`, plain JSON on `text/plain`, or JSON embedded in SVG `<metadata id="counterpunch-clipboard">`. The wire shape is a `font-editor-clipboard` envelope (`clipboardSchema` / `clipboardSchemaVersion` / `clipboardItems`); Counterpunch’s document lives under `clipboardItems.counterpunch` (`version: 1`, `kind: "selection" | "glyphs"`). Produced by Counterpunch copy and by the Glyphs script `tools/glyphs/Copy to Counterpunch.py`. Coordinates are kept absolute. Closed paths from Glyphs use Glyphs’ node order (start node last); paste rotates them so the start node is at index 0. Component pastes preserve the full Glyphs affine transform (`GSComponent.transform`).
2. **Fontra JSON** — only from the tagged Chromium MIME `fontra/json-clipboard` / `web fontra/json-clipboard` (`type: "fontra-layer-glyphs"` for layer objects, `type: "fontra-glyph-array"` for whole glyphs). Fontra JSON mirrored on `text/plain` is ignored. Those web custom formats are read via `navigator.clipboard.read()` (merged with paste `DataTransfer`), because Chromium does not expose them on the sync paste event. Drawing-object pastes keep absolute coordinates (paths, components with DecomposedTransform → affine, anchors, local guidelines). Whole-glyph pastes map Fontra `sourceLocations` to clipboard stations and each glyph source drawing to `DefaultForMaster` by station index (same view gating and station-count rules as Counterpunch whole-glyph paste).
3. **SVG** — from Illustrator, Glyphs’ SVG fallback, and other apps. Path pastes are centered horizontally in the drawing width and vertically between the visible descender and highest vertical metric. After centering, horizontal guide origins are placed on the left glyph edge `(0, y)` and vertical guide origins on the highest metrics line `(x, highestMetric)`.

Paste always appends selection / SVG content. Selection / SVG pastes fan out to all linked drawings when the active drawing is linked, and affect only the active drawing when it is unlinked. Before pasting, the current selection is cleared; afterwards the pasted objects on the active drawing are selected.

**Replace Path(s) In-Place** (Edit menu, no shortcut): replaces the geometry of currently selected paths with clipboard path data of matching structure (same closed flag and node-type sequence, with `Move` treated as `Line` like drawing fingerprints). Only fully selected paths are considered; selected anchors, components, guides, and partially selected paths are ignored for matching. Clipboard anchors/components/guides are likewise ignored when comparing path structure. Path counts must match; paths are paired in ascending selection / clipboard order. Closed paths may start at a different node — types are compared cyclically and incoming nodes are rotated to preserve the selected path’s start (so linked-drawing fingerprints stay stable). The replace always targets the **active drawing only**, even when that drawing is linked. Clipboard anchors reposition existing anchors on the active drawing only when those anchors are also selected; unselected anchors are unchanged and no new anchors are created. Whole-glyph clipboard documents are refused.

**View gating:** copy, cut, and paste route by which view has the `.focused` class — not by whether a glyph edit tab is open. Whole-glyph JSON (`kind: "glyphs"`, including Fontra `fontra-glyph-array`) copies/cuts/pastes only when `#view-overview` is focused; selection / SVG / Fontra drawing-object data pastes only when `#view-editor` is focused and glyph editing mode is active; normal text pastes only in editor text mode. Paste (Edit menu and `Cmd/Ctrl+V`) is enabled only when the clipboard kind matches that target; a mismatch is ignored with no alert. The Glyphs paste script uses the same view rule (Font view vs Edit tab). Replace Path(s) In-Place requires the editing view focused and glyph editing mode active. Cut uses the same view gating as copy.

**Whole-glyph paste:** always creates new glyphs. If the clipboard name is free it is used as-is; if it already exists, Counterpunch allocates `name.001`, `name.002`, … (same scheme as Glyphs). New glyphs are inserted immediately after the last existing namesake / `name.NNN` sibling (same placement as Duplicate), then selected. The overview syncs that change incrementally (reuses existing tiles/outlines; only paints new glyphs) and only scrolls when needed: no scroll if already fully visible, minimal scroll if clipped, center if fully off-screen. The overview’s blue “editing” highlight still tracks the glyph stack; scrolling the overview to that glyph is on by default and toggled from Editing View → View → Scroll Overview to Active Glyph. When that preference is on and the app opens already in edit mode from the URL (`mode=edit`), the overview scrolls the restored glyph into view after tiles load if it is visible under the active glyph filter. Clipboard documents include the source font’s stations list and each drawing’s `masterIndex` association. Paste matches drawings to target stations **by station index only** (station counts must match). Drawing copies (`AssociatedWithMaster` without location) are pasted and remain hidden in the UI, as with `.glyphs` import. Brace/intermediate drawings paste only when every location axis key exists in the target font (axis id or tag); otherwise they are skipped and an alert is shown. Feature-variation drawing families are pasted onto the new glyph as associated drawings with the same station matching. Clipboards without this metadata are refused.

**Duplicate Glyph(s):** overview context menu, ⌘D, and Font → Duplicate Glyph(s) clone selected glyphs directly in the model (not via the clipboard), using the same `.001` naming scheme. Each clone is inserted immediately after its source, drops Unicode codepoints, regenerates drawing IDs, and keeps station references.

**Rename Glyph(s):** the overview dialog replaces a search string in the selected names. When that same edit can move a component base or metrics key inside those glyphs onto a glyph that exists afterwards, the dialog offers **Re-wire components and metrics keys to renamed counterparts**. A reference that contains the search string is substituted the same way. A reference such as `a` inside duplicated `aDieresis.001` gets the replacement appended (`a.sc` when `.001` is replaced with `.sc`). The option is hidden when nothing qualifies, and the preview lists each rewire. Confirming applies the rewires in the same undo step as the rename. Only the glyphs being renamed are rewired.

**Overview type-to-select:** with the glyph overview focused, a single printable key selects the first visible glyph that encodes that Unicode character. Keys typed within 1 second append to a buffer and select by glyph-name prefix instead (case-insensitive). Escape / arrow keys / Backspace clear the buffer.

**Overview property panel:** a bottom bar mirrors the editing-view property panel. With exactly one glyph selected it shows editable Name and Unicode fields. Unicode displays comma-separated uppercase hex codepoints (padded to 4 digits, e.g. `0041, 00E4`) and accepts comma- or space-separated input, including optional `U+` / `0x` prefixes. Empty Unicode clears codepoints. Name renames go through `Font.renameGlyphs`. With zero or multiple glyphs selected, Name and Unicode are disabled. An info button beside the Unicode label opens a popup with `Glyph.glyphData` for the single selected glyph in readable form (category, bidi, joining and combining codes spelled out; decompositions and case mappings as codepoints with characters and Counterpunch names); it is disabled unless exactly one glyph is selected. LSB and RSB fields accept the same numeric values and metrics-key syntax as the editing-view property panel (including `=+` / `==-` automatic adjustments), apply to the currently selected drawing (or the station matching the overview location / first station), support multi-glyph edits in one history transaction, show a mixed placeholder when selected glyphs differ, and omit the resolved-value readout beside the text fields. Selection UI updates batch tile flips and defer property-panel rebuilds (drag-select waits until mouseup); multi-glyph LSB/RSB display short-circuits on the first mixed fingerprint and reuses one bounding box per drawing for numeric sidebearings; drag hit-testing caches tile rects for the gesture.

**View keyboard activation:** focusing a view via its shortcut (or click) must move real DOM focus into that view and blur the previous view’s controls (glyph canvas, Ace, terminal, assistant prompt). Otherwise keystrokes can still reach the previously focused control while the new view also handles them. Clicks on text fields or selects already focused inside the active view (for example property-panel inputs in Editing View or Overview) must keep that field’s DOM focus — view click handlers must not immediately re-focus the canvas or view shell. Glyph overview tile clicks, double-clicks, drag-select, and context menus apply immediately even when the overview was not previously the focused view (the click still focuses the view as usual). The focused view’s 3px chrome uses that view’s title color. Every view title bar (including Assistant) has close and maximize buttons to the left of the title; Cmd/Ctrl+Escape activates the focused view’s close button when that button is visible. Top-row views (Font Info, Overview, Editing View) share a three-stage open: collapsed or undersized views expand to the activation minimum (small) without collapsing other expanded top-row views; a second shortcut (or maximize) grows to about half the row (larger); a third fills the row minus the other title bars (max). Font Info is the exception on that last stage: its width never exceeds half the window, so Overview and the Editing View stay open. Each Editing View size stage returns DOM focus to the glyph canvas. Clicking an already-focused view’s title bar, maximizing it, ending a divider drag, committing property-panel fields, closing the last `bindModalEscape` modal, and closing the last tippy menu (toolbar, context, pickers — cancel or item click) all restore DOM focus to the currently focused view’s primary control (canvas, overview/font-info shell, Ace, terminal, or assistant prompt). Collapsing a top-row view always moves focus to the closest still-open top-row view. Bottom-row views keep expand-to-target.

SVG subpaths closed with `Z` / `z` become closed Contours; the start point is not duplicated at the end. Background drawings accept paths only.

#### Clipboard Copy

Copy writes a `font-editor-clipboard` envelope (Counterpunch document under `clipboardItems.counterpunch`, `version: 1`, `nodeOrder: "start-first"`) to `text/plain`, publishes the same document as Fontra tagged MIME via the Async Clipboard API as `web fontra/json-clipboard` (layer-glyphs or glyph-array; sync `setData` is best-effort only), and publishes SVG via the Async Clipboard API as `image/svg+xml` (macOS: `public.svg-image`) so Glyphs/Illustrator Cmd+V can paste paths. Whole-glyph Fontra export uses `locationBase` + empty per-source `location`, with `sourceLocations` keyed by Fontra axis **names** (e.g. `Weight`), not Counterpunch station location tags (`wght`). Nested contours are emitted as one compound SVG path (Illustrator hole); non-nested shapes stay separate. Sync `clipboardData.setData('image/svg+xml')` alone is not enough — Chrome keeps that type in private web clipboard data that native apps cannot see. Async write retries drop optional vendor MIME types if rejected, but keeps trying Fontra tagged MIME before falling back to text/SVG only.

SVG is a lossy interchange path: browsers cannot publish Illustrator AICB/PDF (the formats Glyphs uses for 1:1 unit paste from Illustrator). Glyphs may rescale SVG paste. For correct size and full fidelity into Glyphs, use `tools/glyphs/Paste from Counterpunch.py` (reads the JSON on `text/plain`).

- **Glyph edit view:** copies the current selection (paths, components, anchors, selected guide). SVG includes selected paths only.
- **Glyph overview:** copies each selected glyph as a whole-glyph payload (all foreground drawings, width, metrics keys). SVG includes paths from each glyph’s first foreground drawing.

#### Clipboard Cut

The Edit menu groups Copy, Paste, and Cut between dividers (`Cmd/Ctrl+C` / `V` / `X`). Cut and Copy enable only when the focused view has a copyable selection. Paste enables only when the clipboard kind matches the focused view: whole glyphs in Overview, drawing/SVG selection in outline editing, ordinary text in editor text mode. A type mismatch does not paste and does not alert. Cut is copy followed by delete. Browsers often omit a `cut` event when nothing in the DOM is selected, so the editor also handles the keydown. Native text fields keep the browser cut.

- **Glyph edit view (outline):** writes the same clipboard payload as copy, then deletes those objects. Paths that contributed any selected node are removed entirely (copy already serializes the whole path). Components, anchors, and the selected guide use the existing delete path. Linked-layer deletion matches Delete/Backspace.
- **Glyph edit view (text mode):** cuts the selected text run, same as the existing text Cmd/Ctrl+X.
- **Glyph overview:** copies the selected glyphs, then deletes them with `Font.deleteGlyphs` (features, metrics keys, components, kerning). There is no confirm dialog — paste restores the glyphs. Delete/Backspace still opens the confirm dialog.

The Glyphs paste script clears the current selection and selects the pasted objects.

#### Editing Components

Components, like paths, must be of identical structure across the drawings of a glyph to be compatible. Their decomposed transformations can be edited via the property panel of the editor view. Translation is locked only while the entire drawing is automatically composed. In other words: if any component in a component-only drawing is not automatic and the drawing therefore falls out of automatic composition, all components in that drawing, including components still marked automatic, must remain movable by the user. While a drawing is fully automatic, component translation is derived from automatic composition and therefore not directly editable, while rotation, scale, and skew remain editable. All transformation edits stay local to a drawing, even if the edited drawing is linked with other drawings, while changing the automatic alignment status of a component is updated across all linked drawings.

Decompose (canvas context menu) replaces a component with its recursively flattened outlines at the same shape index, applying the component transform. The action repeats across currently linked sibling drawings. On a background drawing it stays local to that background drawing.

#### Path subtraction and shape order

Closed paths may be marked `format_specific["fip001-boolean"] = "subtraction"` (`Path.boolean.isSubtraction` / `Path.boolean.operation` / the property-panel Subtract checkbox). On `.glyphs` save that flag is stored on the path’s `attr` dictionary and lifted back on open. A subtraction path cuts everything already below it in `drawing.shapes` order. Later shapes draw on top of the hole. The canvas preview punches the cutter out of fills below it without rewriting nodes; path fill and cutter fill use the same transparency (Fill slider in Editing View → View). Additive closed paths and component outlines share one nonzero fill, so reverse counters punch regardless of shape order; only cutters are z-order barriers. Cutter fill covers the whole cutter except where later additive shapes sit on top (those remain in the compiled font). Solids below a cutter lose fill in the overlap, matching the compiled hole. Cutter strokes are dashed in both path and component views. Glyph-overview tiles use the same shape-order punch so holes show against the tile background. Compile runs the same grouping through Linesweeper NonZero difference. Glyphs whose own paths or component tree contain a cutter are fully decomposed at compile (and for post-boolean VF compatibility), then booleaned; other glyphs keep components/VARC. Open paths and the cutter itself are omitted from the compile result.

Selected shapes (paths and components, including mixed selections) move in z-order as a unit: canvas context menu **Arrange** (Bring Forward / Send Backward / Bring to Front / Send to Back). Linked drawings receive the same shape-index permutation. Subtract writes the flag on every selected path at those shape indexes on linked drawings.

When two or more closed paths are selected, the property panel also offers destructive booleans: Union, Difference, Intersection, and Exclusion. They rewrite those paths with linesweeper (NonZero), in ascending shape-index order. Difference keeps the lowest selected path and subtracts the later ones. The same operation runs on every linked drawing. If the resulting contour structures differ, the editor asks before applying; matching structures apply immediately. An error on any drawing applies nothing.

`Glyph.isCompatible` requires matching source fingerprints (including the subtraction flag) **and**, once the compile worker has returned it, matching post-boolean fingerprints for that glyph. Until that cache arrives, the drawing list uses source fingerprints only.

#### Path stroking

Open or closed paths may carry native Glyphs 3 stroke attributes in `format_specific["com.schriftgestalt.Glyphs.attr"]` (`strokeWidth`, optional `strokeHeight` for elliptical nibs, `strokePos` in `0`–`1` with `0.5` center default, `lineCapStart` and `lineCapEnd` with `0` butt, `1` round, `2` round inscribed, `3` square, and `lineJoin` with `0` miter, `1` round, `2` bevel). No custom font data is introduced; `.glyphs` files round-trip these attributes verbatim.

In `counterpunch-core` (`expand_strokes.rs`) and its 1:1 TypeScript mirror (`webapp/js/path-stroke.ts`), stroke expansion uses a deterministic fixed-topology Tiller–Hanson offset per segment without overlap removal (`remove_overlaps = false`) during compilation. Every station with matching skeleton topology, cap styles, and join style expands to the exact same contour and node structure regardless of `strokeWidth` / `strokeHeight`, so variable fonts compile valid `gvar` deltas across stations. The compile pipeline runs `ExpandStrokes` immediately before `Fip001Boolean`. Live edit-canvas and overview-tile rendering expand stroked paths through `collectPunchFillContours` so the filled stroke appears underneath the editable skeleton nodes.

In the bottom `.glyph-property-panel`, selecting paths shows a single `STROKE` cell beside `SUBTRACT`. For unstroked selections it renders only the `STROKE` checkbox; enabling it (or selecting stroked paths) expands the cell inline with `W`/`H` (with link toggle), `Pos`/`Join`, `Start`/`End` cap buttons (with link toggle, hidden when all selected paths are closed, auto-unlocked when start and end caps differ), and an `Expand` button that bakes the expanded contours into editable paths without overlap removal (undoable via `Cmd/Ctrl+Z`).

On-curve nodes also support native Glyphs 4 **Pen Points** stored in `node.format_specific["com.schriftgestalt.Glyphs.userData"]["penPoints"]` (`t`, `width`, `height`, `angle`, `strokePos`), exposed via `Node.penPoints` / `Node.penPoint` / `Node.addPenPoint()` (`PenPoint`) in both Pyodide and `counterpunch-py`, preserved across Y.Doc sync via sparse `_nodeFormatSpecific` on path shape data. Uniform `Path.stroke` and node `Pen Points` are **mutually exclusive** on a given path — both the Python APIs and the property-panel checkboxes enforce the lock (clear one before enabling the other). On paths using Pen Points, selecting an on-curve node reveals perpendicular width bars and outer diamond handles on-canvas (drag for width, `Shift+Drag` for asymmetric position, `Alt/Option+Drag` for nib angle) and the `PEN POINT` cell (`W`, `H`, `A`, `P`, `Expand`) in the property panel.

When an automatically aligned component has more than one eligible target anchor in the current composition, the property panel must offer an anchor override control backed by `Component.anchor`. Leaving that control unset keeps the component on the default automatic target selection for its anchor family.

#### Automatic Glyph Composition

Drawings that contain only components and no paths are automatically composed by the editor only when every component explicitly stores `alignment = 1`. When a new station is added, newly created drawings that qualify as automatic are recomposed in the same add-station Yjs packet (after Rust interpolation, before the packet is applied); non-automatic new drawings keep their interpolated placements. Adding or removing a station must then run a full editing-font compile (not outline-only) so the compiled variable font absorbs the changed station topology in `fvar` / `avar` / `gvar`; otherwise locations at the new extrema fall back to the default station while the object-model outlines look correct.

When a new station’s designspace location lies outside the current axis coverage, that same add-station commit must extend the axis userspace min/max (and, when an axis map exists, append an extrapolated map endpoint) so the new station is inside the declared range before interpolation, slider rebuild, live outline interpolation, and full compile run. Drawing interpolation for the new station must use the station’s designspace location (never the extrapolated userspace endpoint as if it were designspace), and must normalize against the extended axes. When add/remove-station produces more sparse `layerTargets` than the worker metadata soft cap, the forwarded `applyYjsUpdate` metadata falls back to whole-glyph cache refresh (plus stations/axes hints) instead of failing and quarantining the worker.

Font Info axis Mapping edits may move map-point userspace values past the previous axis min/max; committing those points must widen userspace min/max to cover the map. Editing userspace Minimum/Maximum must also retarget any map endpoint that sat on the previous min/max value.

Editor variable-axis sliders always follow the font model's userspace axis min/max/default (and rebuild immediately when those fields or the axis map/list change). They must not remain pinned to a stale compiled-font `fvar` range after Font Info extends or shrinks an axis.

While a slider is still being dragged, landing on a stored drawing location must immediately paint that drawing from the object model in its normal colored form. Drawing matching follows the slider thumb / animation target, not the eased in-between `variationSettings`, so the exact outlines must not wait for the interpolation ease or for mouse-up. Interpolation remains active so leaving that location continues the live interpolated preview.

Axis sliders mark stored drawing locations with small filled circles on the track, under the knob. The track line starts and ends at the first and last marks (same inset as the knob travel); the marks and knob do not move. Circles use the filled-track color (`--text-secondary`) once the knob has passed them and the unfilled-track color (`--border-primary`) before. Approaching a mark snaps the thumb within 2px. After resting on a mark (mouseup), the next drag leaves it smoothly; once the pointer has left that 2px window, the mark snaps again even in the same drag.

Anchors serve both OpenType GPOS attachment features and automatic component arrangement in the editor at design-time. A base component may expose anchors such as `top` or `bottom`, and a mark component may expose matching attachment anchors such as `_top` or `_bottom`. During automatic composition, a mark component must snap to the matching base anchor in the same way mark-to-base positioning would attach the mark glyph. Those source anchors are collected recursively through the component stack (`Drawing.computedAnchors()`): a composite such as oslash that stores no `top` of its own still exposes `o`'s `top` to oslashacute. Recursion stops on a drawing that already stores an incoming attachment anchor (`_top`, `_bottom`, …): nested components there are drawings (for example `dotbelow-ar` built from `dotabove-ar`) and must not contribute a competing `_top`. Stored anchors on a drawing override computed names. `Glyph.applyComputedAnchors()` copies the computed set onto each foreground drawing (all names, or a given list).

If a glyph drawing contains multiple anchors of the same family, alternative anchors are distinguished by a freely chosen suffix after an underscore, such as `top_alt` or `top_viet`. A component may explicitly choose one of these alternative target anchors via the `Component.anchor` attribute. The editor must treat the unsuffixed anchor and all suffixed variants as one anchor family for attachment purposes, while preserving the exact chosen target name on the component.

Automatic composition is intended for three common cases: a single non-mark component (the referenced glyph’s Unicode `general_category` does not start with `M`), a base component followed by one or more mark components, or multiple base components. In base-plus-mark compositions, the base component must come first and combining mark components after it. When multiple marks are present, they stack in shape order. For stacking to work, a mark glyph must usually contain both its attachment anchor such as `_top` and its own outgoing anchor such as `top`, so later marks can attach to it in turn.

When an automatically aligned component does not attach to an anchor, automatic composition must preserve that component’s stored vertical offset instead of resetting it to the origin. This applies to unattached automatic mark components as well as unattached automatic base components. Only the stored horizontal offset is limited to the leading unattached component, because that component establishes the running base advance for the composition. Later unattached bases are placed at that running advance plus the resolved LTR kerning between the previous unattached base and the current one, using the same glyph-then-group preference as text-mode kerning overlays (`station.kerning` on the drawing’s station). Attached marks and `#entry`/`#exit` chains stay purely anchor-placed. This is required for authored automatic composites whose single component is intentionally raised or shifted, such as suffixed mark variants built from one mark component.

Automatic alignment keeps composite metrics derived from their base components. Changing the metrics of a base glyph must therefore update compatible automatically composed glyphs that reference it. Changing a kerning pair or kern-group membership that those unattached ligature bases resolve to must rebuild the affected automatic ligatures in the same history transaction. Mark components attached through anchors must not expand the automatically derived sidebearings. If extra spacing is needed beyond the automatic metrics, that spacing must be expressed as an explicit adjustment on the composite rather than by letting attached marks redefine the sidebearings.

Automatic composition also depends on anchor positions. Moving an anchor on a glyph must therefore rebuild any compatible automatically composed downstream glyphs that attach to that anchor family, update the editing font from that rebuilt data, and do so both for direct edits and for undo or redo of those edits.

Glyphs components preserve their stored placement unless they explicitly store `alignment = 1`. Omitted alignment metadata and all other alignment values take a component-only drawing out of automatic composition, allowing manual placement of all of its components. Enabling automatic alignment writes `alignment = 1` on every component in the drawing; only then does the drawing return to automatic composition. Changing automatic alignment state or a component’s explicit target-anchor override must rebuild the automatic composition immediately. Adding a component with `Drawing.addComponent()` must, in that same history transaction and Yjs packet, enable automatic alignment on every component of the drawing when the composition engine can place it (component-only; no paths; unattached non-mark bases, including several as a ligature, or every non-first component attaching by anchors). The new component is then recomposed immediately. A drawing that still has paths, or that the engine cannot place, stays manual.

When a drawing becomes automatically composed by enabling automatic alignment on every component, the glyph receives kerning groups from its resolved bases, independently on each side. The left group is taken from the first contributing base’s left side and the right group from the last contributing base’s right side. If a base is itself automatically composed, follow that chain recursively until a non-automatic glyph. If that terminal glyph has no group on a side, create one named after the glyph and add the terminal glyph to it, then add the composite to those groups. This assignment runs only at that enablement; rebuilds, reference changes, and turning automatic alignment off must not add, replace, or remove these groups. The same commit must recompile the editing font with kerning enabled and reshape the current text, so pair spacing updates immediately from the new groups.

Sidebearings of automatically composed drawings cannot be edited directly because they are derived from the base glyph. The property panel must therefore present those fields as automatic unless the user has supplied an explicit signed `=+` / `=-` (or drawing-local `==+` / `==-`) override. Imported non-operator metrics keys that merely restate the implicit automatic derivation, such as direct references to the first or last chained base glyph, must not appear as explicit keys on an automatic drawing and must not replace the implicit automatic sidebearings. On automatic drawings those signed operators are a delta on the derived sidebearing. On non-automatic drawings the same syntax is a persistent signed pin (`=-20` keeps the sidebearing at -20 after outline edits), not an offset; unsigned `=40` constants pin the same way on non-automatic drawings and are rejected on automatic drawings.

Automatically aligned components must be visually distinguished from manually positioned components in the editor so their derived placement is apparent at a glance. Both kinds of components must draw their explicit path outlines with a 1 px stroke. Automatically aligned components use a muted blue fill with a darker blue stroke; manually positioned components use a muted orange fill with a darker orange stroke. Selected and hovered states keep that same hue, stronger.

#### Chained Base Components

Automatic composition must also support left-to-right chains of multiple base components connected by `#exit` and `#entry` anchors. A preceding base component may expose `#exit`, and the following base component may expose `#entry`. The composer must align those two anchors exactly. More than two base components may be chained in shape order; any middle base component must therefore expose both `#entry` and `#exit`, while the first chained base needs `#exit` and the last chained base needs `#entry`.

This chained-base behavior only participates in automatic composition when those base components are automatic too. If any base component in the chain is not automatically aligned, the drawing is no longer an automatically composed drawing and the chained-base placement rule does not apply.

For chained base components, derived metrics must come from the base chain itself rather than from summing standalone advances blindly. The automatically composed glyph must use the LSB of the first base glyph in the chain and the RSB of the last base glyph in the chain, with interior overlaps or joins determined by the aligned `#exit`/`#entry` anchors. Automatic ligatures such as AE follow the same first/last rule for kerning groups when automatic alignment is enabled.

Changes to chained-base source glyphs, including metrics changes and edits to `#entry` or `#exit` anchor positions, must rebuild inheriting automatic composites immediately and in the same transaction path as the existing automatic glyph composer.
