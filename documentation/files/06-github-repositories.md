# GitHub repositories

Counterpunch opens fonts straight from GitHub repositories and saves your work back as commits or pull requests. **Public repositories require no sign-in** — Counterpunch only asks you to sign in when you save or when you open a private repository.

## Opening a font from GitHub

In the launcher’s **GitHub** section, click **Add repository or URL…** and paste either `owner/repo` or any GitHub link:

- a repository (`https://github.com/owner/repo`)
- a branch or subfolder (`…/tree/feature-branch/sources`)
- a specific font file or package (`…/blob/main/sources/Font.glyphs`, or a `raw.githubusercontent.com` link)
- a pull request (`…/pull/42`), release tag (`…/releases/tag/v1.2.0`), or commit (`…/commit/a1b2c3d`)

Direct font links open right away. Click **Open…** in the GitHub section to browse branches, open pull requests (including draft and fork PRs), and tags inside any added repository. Each branch, PR, tag, or commit opens in its own window, so you can compare `main` and a PR side by side.

Both single-file formats (`.glyphs`, `.babelfont`) and multi-file folder formats (`.ufo`, `.designspace`, `.glyphspackage`) are supported. Saving a multi-file font uploads only the files that changed, in one clean commit.

## One-click shareable links

Prefix any normal GitHub URL with `https://editor.counterpunch.space/?file=` to create a one-click link for a `README.md`, issue, or pull request:

```text
https://editor.counterpunch.space/?file=https://github.com/owner/repo/blob/main/sources/Font.glyphs
https://editor.counterpunch.space/?file=https://github.com/owner/repo/pull/42
https://editor.counterpunch.space/?file=https://github.com/owner/repo/tree/main/sources
```

If the link points to a folder, PR, or repository with multiple fonts, Counterpunch shows a quick picker (or opens the font directly if there is only one). You can also use the compact `github://` form:

```text
https://editor.counterpunch.space/?file=github://owner/repo/sources/Font.glyphs
https://editor.counterpunch.space/?file=github://owner/repo@pr:42/sources/Font.ufo
https://editor.counterpunch.space/?file=github://owner/repo@branch:feature%2Fbold/sources/Family.designspace
```

## Signing in and saving

Sign in when you are ready to save (`Cmd/Ctrl+S` or **File → Save As… → GitHub**) or open a private repo:

- **Connect GitHub**: Sign in with GitHub in a popup.
- **Use an access token**: Paste a fine-grained personal access token with **Contents** and **Pull requests** set to *Read and write* (handy if your organization restricts OAuth apps).

### Where your save goes

The first time you save in a window, Counterpunch asks where to commit based on your permissions:

- **Commit directly** to the current branch or open pull request branch.
- **Create a new branch** (custom name or `counterpunch-1`, `counterpunch-2`, …) with an option to open a regular or **Draft** pull request.
- **Fork and open a pull request** automatically on GitHub’s servers when you don’t have push access to a public repo.

Read-only views (tags, commits, closed PRs) always guide you to save to a new branch or fork. Later `Cmd/Ctrl+S` saves in the same window commit straight to that chosen branch with a clear automatic commit message. If someone else pushed first, Counterpunch keeps your edits safe and lets you save to a new branch instead.

## Rate limits and signing out

- **Rate limits**: Public font reads use `raw.githubusercontent.com` so even a 1,000-glyph `.ufo` uses almost none of GitHub’s anonymous 60 requests/hour limit. Signing in raises your quota to 5,000 requests/hour.
- **Sign out**: Click your GitHub account in the launcher’s GitHub header and choose **Sign out**. To revoke access permanently, remove Counterpunch on [GitHub’s Applications page](https://github.com/settings/applications).
