# Filesystem Plugins

Filesystem plugins are the editor's file backends: **Memory** (OPFS; shown to users as _Browser storage_), **Disk** (File System Access API; shown as _This computer_), **Cloud** and **GitHub**. The launcher, font windows (`font-files.ts`), font manager and script editor talk to `pluginRegistry`; I/O goes through a `FileSystemAdapter`.

## Layout

```
webapp/js/filesystem-plugins/
  filesystem-plugin.ts   # FilesystemPlugin + shared types
  registry.ts            # pluginRegistry (do not import plugin classes here)
  index.ts               # re-exports; registers Memory + Disk + GitHub
  plugins/
    memory-plugin.ts
    disk-plugin.ts
    github-plugin.ts     # save -> branch + pull request
    github-adapter.ts    # git tree, raw contents, one commit per save
    cloud-plugin.ts      # registered from bootstrap.ts
webapp/js/github/
  github-client.ts         # REST calls, raw.githubusercontent.com reads, rate-limit tracking, forks/refs
  github-session.ts        # login + public/account repos, ref-aware path & URL parsing, IndexedDB
  github-commit-message.ts # commit message from a SaveSummary
  github-fonts.ts          # font sources, folders, and ref-aware font keys
  github-dialogs.ts        # launcher: sign-in, account, add repo/URL, branch/PR/tag browser
  github-save-dialogs.ts   # inline sign-in on save, save-target picker, rate-limit dialog
  github-sign-in.ts        # github-login.html: trade the website's one-time code
  github-login-page.ts     # entry of github-login.html, where the sign-in popup ends
```

Adapters: [`webapp/js/file-system-adapter.ts`](../webapp/js/file-system-adapter.ts) (OPFS, native disk) and [`webapp/js/cloud-adapter.ts`](../webapp/js/cloud-adapter.ts).

## Add a plugin

1. Add `plugins/foo-plugin.ts` that `extends FilesystemPlugin`.
2. Import `FilesystemPlugin` from `../filesystem-plugin` (never from `index.ts`).
3. Implement `getId()`, `getName()`, `getIcon()`, and pass an adapter to `super(...)`.
4. Override only hooks that differ from the defaults.
5. Register: Memory/Disk in `index.ts`; Cloud stays in `bootstrap.ts` (`window.cloudPlugin` + `pluginRegistry.register`).

Turn a backend off with `isVisibleInUI()` (Cloud is on via `CLOUD_PLUGIN_UI_ENABLED`).

## Hooks

| Hook                                                                       | Default             | Override when                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getId` / `getName` / `getIcon`                                            | abstract            | Always                                                                                                                                                                                                                                                               |
| `getAdapter()`                                                             | constructor adapter | Almost never                                                                                                                                                                                                                                                         |
| `canSave()`                                                                | `true`              | Read-only backend; Cloud also runs shard size + owner quota                                                                                                                                                                                                          |
| `prepareToSave()` / `prepareToSeed()`                                      | no-op               | Refresh plugin-owned data (Cloud: catalog + deps) before save/seed                                                                                                                                                                                                   |
| `afterSave(summary)`                                                       | no-op               | Publish a save as one unit after every file is written. `summary` (`SaveSummary`) names the font, the glyphs the save changed (null for the whole font) and whether font-level data changed (GitHub: one commit with a message built from it, then its pull request) |
| `canAddGlyphs(n)` / `getCachedCanAddGlyphs(n)`                             | `{ allowed: true }` | Cloud: owner glyph quota vs live count. Dialog awaits `canAddGlyphs`; Python/`Font.addGlyph` uses the sync cache.                                                                                                                                                    |
| `canSubmitCollabUpdate(requests)` / `notifyCollabSubmitRejected(decision)` | allow / no-op       | Cloud: 5 MiB packet and shard cap; live commit asks before emit and force-reverts on reject.                                                                                                                                                                         |
| `stripOwnedFontData(fontJson)`                                             | passthrough         | Remove plugin-owned keys before Save As to another plugin                                                                                                                                                                                                            |
| `getDefaultPath()`                                                         | `'/'`               | Start elsewhere (Memory: `/user`)                                                                                                                                                                                                                                    |
| `isVisibleInUI()`                                                          | `true`              | Feature-flag a backend (Cloud)                                                                                                                                                                                                                                       |
| `handleSaveAs()`                                                           | off                 | Custom Save As (Cloud)                                                                                                                                                                                                                                               |
| `handleOpenPath()`                                                         | off                 | Paths the adapter cannot read                                                                                                                                                                                                                                        |

Cloud sharing/rooms stay on `CloudPlugin`.

An adapter that only stages writes until `afterSave` also implements `discardPending()`. A failed save calls it, so nothing half-saved is published later, and the next save writes all the changes again. Without it, each written or deleted file counts as saved at once.

**Disk** holds one document per font window, not a folder. The launcher and Save As pick files with the system pickers (`webapp/js/font-windows/`); each pick becomes a `DiskDocument` in IndexedDB (`counterpunch-documents`) with the picked handle and, for packages and `.designspace`, the parent folder the user granted. `DiskPlugin.attachDocument(doc)` roots its `DocumentRootAdapter` at that parent folder, or at a one-entry stand-in folder that holds only the picked file or package, so the font’s path is always `/<name>` and its URI `disk://<id>/<name>`. A `FileSystemObserver` on the document reports outside changes as before.

**GitHub** opens public repositories transparently without signing in (using `raw.githubusercontent.com` for public file contents so multi-file opens consume zero REST API quota, with fallback to `/contents` and a pre-flight rate-limit check in `checkRateLimitForFiles` before reading `.ufo`, `.designspace`, or `.glyphspackage` folders over the REST API). Paths carry the repository and an optional ref (`/owner/repo/path` or `/owner/repo@<ref>/path` where `<ref>` is `branch:`, `pr:`, `tag:`, or `commit:`), with `.` and `..` normalization for `.designspace` relative UFO paths and per-directory listing fallback when a repository’s recursive git tree is truncated. Writes, deletes, and renames buffer in memory and commit atomically via inline UTF-8 `POST /git/trees` chunks (falling back to `createBlob` only for binary files). On save, `GitHubPlugin.afterSave(summary)` prompts inline for sign-in when unauthenticated or on 401, then lets the user pick a save target on first save (direct branch commit, open PR update including fork PRs, new branch + optional regular or draft PR, or server-side Fork & PR with fork-ready polling and `merge-upstream` sync when `!canPush`), remembering that target for subsequent `Cmd+S` saves in the same window and recovering from HTTP 422 non-fast-forward conflicts. Signing in uses the website’s GitHub OAuth App (`/api/github/oauth/start` -> `github-login.html` -> BroadcastChannel `onGitHubSignIn`) or a pasted personal access token.

Cloud live sessions keep WebSockets on `font-core`, `font-deps`, and the sticky active glyph. `font-deps` is a separate Y.Doc (UUID-keyed per-edge CRDT; no reverse graph stored). Sparse hydrate: live `font-deps` first, FEA alts of seeds only, reverse\* component/`both` from seeds+alts, forward\* strict component into **working**, metrics/`both` stems **hidden**. Do not GSUB-close the reverse set. Do not reverse from hidden metrics sources. One plan and one glyph fetch before first paint. Other glyphs catch up via framed `GET /shards/:path/live` after core `glyphRevisions`, retried until `sync.revision` matches. Reconnect sends `checkpointLogId` and `appliedLogId`; if `appliedLogId` is behind the current checkpoint the server sends `rebaseline-required` and the adapter must HTTP-bootstrap again (never drop unsent updates). Room `/status` exposes `compactStatus` and `tailFull`; `tail_full` keeps the socket connected read-only. Cloud Save/seed and live commit both enforce a 5 MiB packet/shard cap via `prepareToSave` and `canSubmitCollabUpdate`. Outgoing cloud transactions persist in an IndexedDB write-ahead log before they are sent; glyph HTTP publishes ACK before core `glyphRevisions` is stamped. Published generations are server-attested per-shard R2 keys; rollback rewinds rooms to those keys before D1 switches. See `strategy/CLOUD_COLLABORATION_ARCHITECTURE.md` (UI sparse hydration) and `APP.md`.
