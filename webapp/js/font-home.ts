// Where the font is saved, and what its file held when the main window last
// read or wrote it. Main sends this to its linked windows whenever it changes,
// so that one of them can go on in its place, with the same file.

import type { DiskPlugin } from './filesystem-plugins/plugins/disk-plugin';
import type { OpenedFont, SourceSnapshot } from './font-manager';
import {
    FolderSourceState,
    folderSourceFormatForPath,
    type FolderSourceRecord
} from './folder-source';
import { updateUrlState } from './url-state';

/** Empty if nobody knows what the file held. */
export type SourceBaseline = {
    sourceFileHash?: string;
    folderSource?: FolderSourceRecord;
};

export type FontHome = {
    /** As the page’s URL names it. */
    uri: string;
    pluginId: string;
    path: string;
    baseline: SourceBaseline;
};

/**
 * Create a canonical two-slash file URI from plugin ID and path:
 *   `memory://Fustat.glyphs`
 *   `cloud://<assetId>`
 *   `disk://<docId>/<name>`
 *   `github://<owner>/<repo>[@<ref>]/<path>`
 */
export function createFileUri(pluginId: string, path: string): string {
    const uri = normalizeFileUri(
        path.startsWith(`${pluginId}:/`)
            ? path
            : `${pluginId}://${path.replace(/^\/+/, '')}`
    );
    // A disk font's path is `/<name>` inside its document; the URI also
    // names the document, because browsers never reveal where files are.
    const doc =
        pluginId === 'disk' &&
        (window.pluginRegistry?.get('disk') as DiskPlugin | undefined)
            ?.document;
    return doc ? uri.replace('disk://', `disk://${doc.id}/`) : uri;
}

export const normalizeFileUri = (uri: string): string =>
    uri
        .replace(/^(\w+):\/+/, '$1://')
        .replace(/^memory:\/\/user\//, 'memory://');

export const cloudAssetOfUri = (uri: string | null): string | null =>
    /^cloud:\/+(.+)$/.exec(uri ?? '')?.[1] ?? null;

export function readFontHome(font: OpenedFont): FontHome {
    const pluginId = font.sourcePlugin.getId();
    const { path, fileHandle, folderSource, sourceFileHash } = font;
    // A new font is on Disk without a file, whichever one was open before.
    const isStored = pluginId !== 'disk' || !!fileHandle || !!folderSource;
    return {
        uri: isStored
            ? createFileUri(pluginId, path)
            : normalizeFileUri(`disk://${path}`),
        pluginId,
        path,
        baseline: { sourceFileHash, folderSource: folderSource?.toRecord() }
    };
}

/** A linked window’s font is where main says. */
export function adoptFontHome({ uri, pluginId, path }: FontHome): void {
    updateUrlState({ file: uri });
    if (window.stateManager) window.stateManager.editor_file = uri;
    const font = window.fontManager?.currentFont;
    const plugin = window.pluginRegistry?.get(pluginId);
    if (!font || !plugin) return;
    font.path = path;
    font.sourcePlugin = plugin;
    void window.fontManager?.updateFontDisplay?.();
    window.saveButton?.updateButtonState?.();
}

/** Not a hash of any file, so that saving asks before it replaces one. */
const UNKNOWN = 'unknown';

/**
 * What to compare the file with when the font is saved, for a font that isn’t
 * what the file holds now. `now` is the file as just read.
 */
export function snapshotOfBaseline(
    { sourceFileHash, folderSource }: SourceBaseline,
    path: string,
    now: SourceSnapshot
): SourceSnapshot {
    if (!folderSourceFormatForPath(path))
        return { sourceFileHash: sourceFileHash ?? UNKNOWN };
    if (folderSource)
        return { folderSource: FolderSourceState.fromRecord(folderSource) };
    now.folderSource?.forgetContents();
    return now;
}
