// Resolve any https://github.com/... (or raw.githubusercontent.com/...) URL
// passed via `?file=` into a concrete GitHub adapter path:
// - Resolves branch names containing `/` via `listBranches()`
// - Auto-opens when a repo, PR, tag, commit, or folder URL holds one font
// - Shows a quick font picker when it holds multiple fonts

import { GitHubClient } from './github-client';
import { fontSourcesIn, type GitHubFontSource } from './github-fonts';
import {
    formatGitHubRefLabel,
    formatGitHubRepoPrefix,
    parseGitHubUrl,
    repositoryLabel,
    type GitHubRef,
    type GitHubRepositorySpec
} from './github-session';
import type { GitHubPlugin } from '../filesystem-plugins/plugins/github-plugin';
import { escapeHtml, icon, openDialog } from '../font-windows/dialogs';
import {
    FONT_FORMATS,
    fontFormatKind,
    fontFormatOf
} from '../font-windows/font-formats';
import { holdLoadingScreen } from '../font-windows/loading-hold';

/**
 * Resolve an ambiguous `/tree/` or `/blob/` URL whose branch name may contain
 * `/` (e.g. `feature/bold/sources/Font.glyphs`) against the repo's branches.
 */
export async function resolveAmbiguousBranchPath(
    client: GitHubClient,
    segments: string[]
): Promise<{ ref: GitHubRef; path: string | null }> {
    const branches = await client.listBranches(3).catch(() => []);
    let bestMatch: string | null = null;
    for (const branch of branches) {
        const parts = branch.name.split('/');
        if (parts.length > segments.length) continue;
        if (parts.every((part, idx) => segments[idx] === part)) {
            if (!bestMatch || branch.name.length > bestMatch.length) {
                bestMatch = branch.name;
            }
        }
    }
    if (bestMatch) {
        const consumed = bestMatch.split('/').length;
        const rest = segments.slice(consumed).join('/');
        return {
            ref: { kind: 'branch', name: bestMatch },
            path: rest || null
        };
    }
    return {
        ref: { kind: 'branch', name: segments[0] },
        path: segments.length > 1 ? segments.slice(1).join('/') : null
    };
}

/** Show a picker when a GitHub repo, PR, tag, commit, or folder holds several fonts. */
export function pickGitHubFont(
    spec: GitHubRepositorySpec,
    ref: GitHubRef | null,
    fonts: GitHubFontSource[]
): Promise<GitHubFontSource | null> {
    return new Promise((resolve) => {
        const release = holdLoadingScreen();
        let chosen: GitHubFontSource | null = null;
        const refLabel = formatGitHubRefLabel(ref);
        const title = refLabel
            ? `Choose a font from ${repositoryLabel(spec)} (${refLabel})`
            : `Choose a font from ${repositoryLabel(spec)}`;
        const dialog = openDialog({
            title,
            className: 'font-window-folder-fonts font-window-startup',
            overlayClassName: 'font-window-startup-overlay',
            onClose: () => {
                release();
                resolve(chosen);
            }
        });
        dialog.body.innerHTML = `
            <p>This link points to ${fonts.length} font sources. Choose one to open:</p>
            <div class="font-window-list" data-list></div>
            <div class="font-window-dialog-actions">
                <button type="button" class="dialog-button" data-close>Cancel</button>
            </div>`;
        const list = dialog.body.querySelector('[data-list]') as HTMLElement;
        for (const font of fonts) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'font-window-list-row';
            row.innerHTML = `${icon(fontFormatKind(font.format) === 'package' ? 'deployed_code' : 'description')}<span class="name">${escapeHtml(font.path)}</span><span class="meta">${escapeHtml(FONT_FORMATS[font.format].ext)}</span>`;
            row.addEventListener('click', () => {
                chosen = font;
                dialog.close();
            });
            list.append(row);
        }
    });
}

/**
 * Resolve any `https://github.com/…` or `https://raw.githubusercontent.com/…`
 * URL into a concrete GitHub adapter path (`/owner/repo[@ref]/path/to/font`).
 * Returns `null` if the user cancels the font picker.
 */
export async function resolveGitHubUrlForOpen(
    url: string,
    plugin: GitHubPlugin,
    options: {
        pickFont?: (
            spec: GitHubRepositorySpec,
            ref: GitHubRef | null,
            fonts: GitHubFontSource[]
        ) => Promise<GitHubFontSource | null>;
    } = {}
): Promise<string | null> {
    const target = parseGitHubUrl(url);
    if (!target) {
        throw new Error(`Not a recognized GitHub URL: ${url}`);
    }
    await plugin.refresh();
    const adapter = plugin.getGitHubAdapter();
    let ref = target.ref;
    let filePath = target.path;

    if (target.ambiguousSegments?.length) {
        const client = adapter.client(target);
        const resolved = await resolveAmbiguousBranchPath(
            client,
            target.ambiguousSegments
        );
        ref = resolved.ref;
        filePath = resolved.path;
    }

    // Direct font file or package (.glyphs, .ufo, .designspace, .glyphspackage, …).
    if (filePath) {
        const clean = filePath.replace(/^\/+|\/+$/g, '');
        const last = clean.split('/').pop() ?? '';
        if (fontFormatOf(last)) {
            return `${formatGitHubRepoPrefix(target, ref)}/${clean}`;
        }
    }

    // Repo, PR, tag, commit, or subfolder URL: find font sources inside it.
    const allPaths = await adapter.filePaths(target, ref);
    const folderPrefix = filePath
        ? `${filePath.replace(/^\/+|\/+$/g, '')}/`
        : '';
    const scopedPaths = folderPrefix
        ? allPaths.filter((p) => p.startsWith(folderPrefix))
        : allPaths;
    const fonts = fontSourcesIn(scopedPaths);
    if (fonts.length === 0) {
        const refText = formatGitHubRefLabel(ref);
        throw new Error(
            `No font sources found in ${repositoryLabel(target)}${refText ? ` (${refText})` : ''}${folderPrefix ? ` under ${folderPrefix.slice(0, -1)}` : ''}.`
        );
    }
    if (fonts.length === 1) {
        return `${formatGitHubRepoPrefix(target, ref)}/${fonts[0].path}`;
    }
    const picker = options.pickFont ?? pickGitHubFont;
    const chosen = await picker(target, ref, fonts);
    if (!chosen) return null;
    return `${formatGitHubRepoPrefix(target, ref)}/${chosen.path}`;
}
