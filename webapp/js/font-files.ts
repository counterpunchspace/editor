// Opening and saving font sources: open a path from a filesystem plugin,
// Save As, the startup font named in the URL, and outside changes to a font
// opened from this computer. The launcher picks what to open.

import {
    isPartiallyLoadedFont,
    PARTIAL_FONT_SAVE_AS_MESSAGE
} from './font-windows/font-formats';
export { isPartiallyLoadedFont, PARTIAL_FONT_SAVE_AS_MESSAGE };
import { campaignQuery } from './campaign-tags';
import { getErrorMessage } from './type-guards';
import { flushPendingEdits } from './pending-edits';
import { type NativeAdapter } from './file-system-adapter';
import {
    documentKeyFromUrl,
    isLaunchWindow,
    listenForLaunchedFiles,
    noteDocumentIdentity,
    openDiskDocumentFromUrl,
    showFontUnavailable,
    takeOverFromOtherWindow
} from './font-windows/font-window';
import {
    holdLoadingScreen,
    whenLoadingScreenFree
} from './font-windows/loading-hold';
import { showNotice } from './font-windows/dialogs';

/** A memory URL for a font that is not in the session should open the default
 * font. Disk and cloud URLs still tell the user the file is missing. */
export function missingFontUrlAction(
    pluginId: string
): 'default-font' | 'alert' {
    return pluginId === 'memory' ? 'default-font' : 'alert';
}
import {
    pluginRegistry,
    FilesystemPlugin,
    DiskPlugin,
    GitHubPlugin
} from './filesystem-plugins';
import { GitHubRateLimitError } from './github/github-client';
import { showGitHubRateLimitDialog } from './github/github-save-dialogs';
import {
    formatGitHubRepoPrefix,
    parseGitHubUrl
} from './github/github-session';
import { resolveGitHubUrlForOpen } from './github/github-url-open';
import { Logger } from './logger';
const { waitForFontEditorReady } = require('./editor-startup-ready.js');
import {
    fontCompilation,
    requestOpenFontConversion,
    requestOpenFontSparse
} from './font-compilation';
import {
    buildLocalSparseBootstrap,
    computeLocalWorkingSetNames,
    type LocalSparseBootstrapPayload
} from './local-sparse-hydrator';
import {
    timelineMark,
    timelineSpanEnd,
    timelineSpanStart
} from './perf-timeline';
import {
    beginLoadingCursor,
    endLoadingCursor,
    withLoadingCursor
} from './loading-cursor';
import { reloadLinkedEditorWindows } from './window-buttons';
import { isLinkedPeerSnapshotSearch } from './window-sync';
import { readUrlState, updateUrlState } from './url-state';
import { fontHandoverDetail, readFontHandover } from './font-handover';
import { loadFontHandover, type FontHandover } from './main-takeover';
import { diskDocumentIdFromPath } from './font-windows/disk-documents';
import { getDiskDocument } from './font-windows/document-store';
import { TOUR_FUSTAT_PATH, TOUR_SAMPLE_TEXT } from './tour-slides';
export function shouldHandleOpenPathBeforeEditorReady(
    pluginId: string,
    path: string
): boolean {
    return pluginId === 'cloud' && path.startsWith('cloud://');
}
import {
    fileContentsBytes,
    serializeCachedLocalFontForSourceSave,
    serializeFontForSourceSave,
    type BabelfontJsonSource,
    type GlyphsFormatVersion,
    type SourceSnapshot
} from './font-manager';
import {
    FolderSourceState,
    folderSourceFormatForPath,
    folderSourceRoot,
    hashBytes,
    readFolderSource,
    describeUnread
} from './folder-source';
import { notifyLoadingOverlayHiding } from './welcome-screen';
import {
    cancelManagedFileInternalWrite,
    consumeManagedFileInternalWritePaths,
    extractManagedChangedPaths,
    markManagedFileInternalWrite,
    normalizeManagedPath
} from './managed-file-events';

const console = new Logger('FontFiles');

function armDefaultStartupRegularLocation(): void {
    if (readUrlState().location) {
        return;
    }
    if (window.stateManager) {
        window.stateManager.editor_variation_location = { wght: 400 };
    }
}

type OpenFontOptions = {
    sourcePluginOverride?: FilesystemPlugin;
};

function normalizeOpenComparisonPath(pluginId: string, path: string): string {
    if (pluginId === 'cloud') {
        return path.replace(/^cloud:\/\//, '').replace(/^\/+/, '');
    }

    return path;
}

function isCurrentFontAlreadyOpen(
    path: string,
    sourcePlugin: FilesystemPlugin
): boolean {
    const currentFont = window.fontManager?.currentFont;
    const currentPluginId = currentFont?.sourcePlugin?.getId?.();
    if (!currentFont?.path || !currentPluginId) {
        return false;
    }

    const sourcePluginId = sourcePlugin.getId();
    if (currentPluginId !== sourcePluginId) {
        return false;
    }

    return (
        normalizeOpenComparisonPath(sourcePluginId, currentFont.path) ===
        normalizeOpenComparisonPath(sourcePluginId, path)
    );
}

function isTransientGlyphsParseError(errorMessage: string): boolean {
    return (
        errorMessage.includes('Failed to load .glyphs file') &&
        errorMessage.includes('PlistParse("Missing \'=\' at line 1, column 2")')
    );
}

function describeBinaryPrefix(
    contents: string | Uint8Array | undefined
): string {
    if (contents === undefined) {
        return 'contents=undefined';
    }

    if (typeof contents === 'string') {
        const prefix = contents.slice(0, 32).replace(/\n/g, '\\n');
        return `contents=string len=${contents.length} prefix="${prefix}"`;
    }

    const prefixBytes = Array.from(contents.slice(0, 16), (byte) =>
        byte.toString(16).padStart(2, '0')
    ).join(' ');
    return `contents=uint8 len=${contents.length} bytes=${prefixBytes}`;
}

type OpenFontWorkerPayload = {
    filename: string;
    contents: string | Uint8Array | undefined;
    packageEntries: Record<string, Uint8Array> | undefined;
    projectEntries: Record<string, Uint8Array> | undefined;
};

async function runOpenFontWorkerWithRetry<T>(
    path: string,
    extension: string,
    contents: string | Uint8Array | undefined,
    packageEntries: Record<string, Uint8Array> | undefined,
    projectEntries: Record<string, Uint8Array> | undefined,
    sourcePlugin: FilesystemPlugin,
    retryLabel: string,
    failureMessage: string,
    run: (payload: OpenFontWorkerPayload) => Promise<T>
): Promise<T> {
    const maxAttempts = extension === 'glyphs' ? 2 : 1;
    const payload: OpenFontWorkerPayload = {
        filename: path.split('/').pop() || path,
        contents,
        packageEntries,
        projectEntries
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await run(payload);
        } catch (error: unknown) {
            const errorMessage = getErrorMessage(error);

            if (
                attempt < maxAttempts &&
                isTransientGlyphsParseError(errorMessage)
            ) {
                console.warn(
                    `Transient glyphs parse failure; retrying ${retryLabel}`,
                    {
                        attempt,
                        maxAttempts,
                        pluginId: sourcePlugin.getId(),
                        path,
                        extension,
                        debugPrefix: describeBinaryPrefix(contents)
                    }
                );
                await new Promise((resolve) => setTimeout(resolve, 150));
                continue;
            }

            throw error;
        }
    }

    throw new Error(failureMessage);
}

async function fetchLocalSparseInitialGlyphs(
    glyphNames: string[]
): Promise<Array<Record<string, unknown>>> {
    if (glyphNames.length === 0) {
        return [];
    }
    const BATCH_SIZE = 256;
    const allGlyphs: Array<Record<string, unknown>> = [];
    for (let offset = 0; offset < glyphNames.length; offset += BATCH_SIZE) {
        const chunk = glyphNames.slice(offset, offset + BATCH_SIZE);
        const batch = await fontCompilation.requestGlyphsJsonBatch(chunk);
        if (batch.length > 0) {
            allGlyphs.push(...batch);
        }
    }
    return allGlyphs;
}

let diskFontReloadDebounceTimer: number | null = null;
const pendingDiskChangePaths = new Set<string>();
let memoryFilesystemReadyPromise: Promise<void> | null = null;

async function ensureMemoryFilesystemReady(): Promise<void> {
    if (!memoryFilesystemReadyPromise) {
        memoryFilesystemReadyPromise = (async () => {
            const memoryPlugin = pluginRegistry.get('memory');
            if (memoryPlugin) {
                await memoryPlugin.getAdapter().createFolder('/user');
            }
        })();
    }
    await memoryFilesystemReadyPromise;
}

async function waitForPythonEnvironmentReady(): Promise<void> {
    await waitForFontEditorReady();
}

function getFontWatchRoots(fontPath: string): string[] {
    const extension = fontPath.split('.').pop()?.toLowerCase() || '';

    if (
        extension === 'ufo' ||
        extension === 'glyphspackage' ||
        extension === 'glyphpackage'
    ) {
        return [fontPath];
    }

    if (extension === 'designspace') {
        const parent = fontPath.substring(0, fontPath.lastIndexOf('/')) || '/';
        return [parent];
    }

    return [fontPath];
}

export function isPathWithinRoot(path: string, root: string): boolean {
    const normalizedPath = normalizeManagedPath(path);
    const normalizedRoot = normalizeManagedPath(root);

    if (normalizedRoot === '/') {
        return normalizedPath.startsWith('/');
    }

    if (normalizedPath === normalizedRoot) {
        return true;
    }

    return normalizedPath.startsWith(`${normalizedRoot}/`);
}

export function changedPathsAffectCurrentFont(
    changedPaths: string[],
    currentFontPath: string
): boolean {
    const watchRoots = getFontWatchRoots(currentFontPath);
    return changedPaths.some((changedPath) =>
        watchRoots.some((root) => isPathWithinRoot(changedPath, root))
    );
}

/**
 * Hand observed disk changes inside the current font's source to the font
 * manager, which tells external edits from Counterpunch's own saves.
 */
async function handleCurrentFontDiskChanges(
    changedPaths: string[]
): Promise<void> {
    const currentFont = window.fontManager?.currentFont;
    if (
        !changedPaths.length ||
        !currentFont ||
        currentFont.sourcePlugin.getId() !== 'disk' ||
        !changedPathsAffectCurrentFont(changedPaths, currentFont.path)
    ) {
        return;
    }
    await window.fontManager.handleExternalSourceChanges(
        changedPaths.map(normalizeManagedPath)
    );
}

/**
 * Create a canonical two-slash file URI from plugin ID and path:
 *   `memory://Fustat.glyphs`
 *   `cloud://<assetId>`
 *   `disk://<docId>/<name>`
 *   `github://<owner>/<repo>[@<ref>]/<path>`
 */
function createFileUri(pluginId: string, path: string): string {
    const directUriPattern = new RegExp(`^${pluginId}:\/\/\/?`);
    let normalizedPath = directUriPattern.test(path)
        ? path.replace(directUriPattern, '')
        : path;
    normalizedPath = normalizedPath.replace(/^\/+/, '');

    if (pluginId === 'memory' && normalizedPath.startsWith('user/')) {
        normalizedPath = normalizedPath.slice('user/'.length);
    }

    // A disk font's path is `/<name>` inside its document; the URI also
    // names the document, because browsers never reveal where files are.
    if (pluginId === 'disk') {
        const doc = (pluginRegistry.get('disk') as DiskPlugin | undefined)
            ?.document;
        if (doc) {
            return `disk://${doc.id}/${normalizedPath}`;
        }
    }

    return `${pluginId}://${normalizedPath}`;
}

function syncEditorFileState(fileUri: string, eventType: string): void {
    updateUrlState({ file: fileUri });
    noteDocumentIdentity(fileUri);

    if (!window.stateManager) {
        return;
    }

    const didChange = window.stateManager.editor_file !== fileUri;
    if (didChange) {
        window.stateManager.editor_file = fileUri;
        window.stateManager.recordEvent(eventType, 'FontFiles', {
            fileUri
        });
    }

    window.stateManager.syncUrlNow?.();
}

export function syncEditorFileStateFromCurrentFont(): void {
    const currentFont = window.fontManager?.currentFont;
    const pluginId = currentFont?.sourcePlugin?.getId?.();
    let path = currentFont?.path;

    if (!pluginId || !path) {
        return;
    }

    // A new font sits on Disk without a document until it is saved; it keeps
    // its `new:///` identity until then.
    if (
        pluginId === 'disk' &&
        !(pluginRegistry.get('disk') as DiskPlugin | undefined)?.document
    ) {
        return;
    }

    // Cloud paths may be stored as 'cloud://assetId' but createFileUri expects
    // just the assetId portion (without the scheme prefix).
    if (pluginId === 'cloud' && path.startsWith('cloud://')) {
        path = path.slice('cloud://'.length);
    }

    syncEditorFileState(createFileUri(pluginId, path), 'file_opened');
}

/** Whether the page’s URL names this font, in whichever way it is written. */
function isFontOfUrl(pluginId: string, path: string): boolean {
    const uri = readUrlState()
        .file?.replace(/^(\w+):\/+/, '$1://')
        .replace(/^memory:\/\/user\//, 'memory://');
    return uri === createFileUri(pluginId, path);
}

/**
 * Parse a file URI into plugin ID and path. Accepts canonical two-slash URIs
 * (`pluginId://path`), legacy three-slash URIs (`pluginId:///path`), legacy
 * `memory:///user/…` paths, and direct GitHub URLs (`https://github.com/…`).
 */
function parseFileUri(uri: string): { pluginId: string; path: string } | null {
    if (/^https?:\/\//i.test(uri)) {
        const target = parseGitHubUrl(uri);
        if (target?.path) {
            const prefix = formatGitHubRepoPrefix(target, target.ref);
            return {
                pluginId: 'github',
                path: `${prefix}/${target.path.replace(/^\/+/, '')}`
            };
        }
        return null;
    }

    const match = uri.match(/^([^:]+):\/\/\/?(.*)$/);
    if (!match) return null;
    const pluginId = match[1];
    let rest = match[2].replace(/^\/+/, '');
    if (pluginId === 'memory' && rest.startsWith('user/')) {
        rest = rest.slice('user/'.length);
    }
    return {
        pluginId,
        path: '/' + rest
    };
}

function onceFontReadyForPath(
    fontPath: string,
    timeoutMs: number,
    onReady: () => void | Promise<void>,
    onTimeout?: () => void
): void {
    let settled = false;

    const finish = () => {
        if (settled) {
            return;
        }
        settled = true;
        window.removeEventListener('fontReady', onFontReady);
        window.clearTimeout(timeoutId);
    };

    const onFontReady = (event: Event) => {
        const detail = (event as CustomEvent<{ path?: string }>).detail;
        if (detail?.path !== fontPath) {
            return;
        }
        finish();
        void onReady();
    };

    const timeoutId = window.setTimeout(() => {
        finish();
        onTimeout?.();
    }, timeoutMs);

    window.addEventListener('fontReady', onFontReady);
}

function queuePostOpenUiRefresh(
    fontPath: string,
    options: { reloadLinkedWindows: boolean }
): void {
    onceFontReadyForPath(fontPath, 15000, async () => {
        try {
            const glyphCanvas = window.glyphCanvas;
            if (glyphCanvas) {
                await glyphCanvas.updatePropertiesUI();
                await glyphCanvas.featuresManager?.updateFeaturesUI?.();
                glyphCanvas.render();
            }

            await window.fontManager?.updateFontDisplay?.();
            await window.fontManager?.updateDirtyIndicator?.();

            if (
                options.reloadLinkedWindows &&
                window.windowRole?.isMainWindow?.()
            ) {
                reloadLinkedEditorWindows();
            }
        } catch (error) {
            console.warn('Post-open UI refresh failed', error);
        }
    });
}

function hideLoadingOverlayForUrlOpen(): void {
    const extendedWindow = window as Window & {
        __unsupportedBrowserWarningRequired?: boolean;
        __unsupportedBrowserWarningAcknowledged?: boolean;
    };

    if (
        extendedWindow.__unsupportedBrowserWarningRequired === true &&
        extendedWindow.__unsupportedBrowserWarningAcknowledged !== true
    ) {
        return;
    }

    whenLoadingScreenFree(() => {
        const loadingOverlay = document.getElementById('loading-overlay');
        if (!loadingOverlay || loadingOverlay.classList.contains('hidden')) {
            return;
        }

        loadingOverlay.classList.add('hidden');
        notifyLoadingOverlayHiding();
    });
}

async function openMemoryUrlFont(fontPath: string): Promise<void> {
    timelineMark('app.startupMemoryUrlOpen.started');
    await ensureMemoryFilesystemReady();
    const memoryPlugin = pluginRegistry.get('memory');
    if (!memoryPlugin || !memoryPlugin.isVisibleInUI()) {
        throw new Error('Memory plugin is not available');
    }

    const urlOpenReadyPromise = waitForUrlOpenFontReady(fontPath);
    await openFont(fontPath, undefined, {
        sourcePluginOverride: memoryPlugin
    });
    await urlOpenReadyPromise;
    timelineMark('app.startupMemoryUrlOpen.ready');
}

function waitForUrlOpenFontReady(fontPath: string): Promise<void> {
    return new Promise((resolve) => {
        onceFontReadyForPath(
            fontPath,
            12000,
            () => {
                hideLoadingOverlayForUrlOpen();
                resolve();
            },
            resolve
        );
    });
}

function finishHandledOpenPath(
    sourcePluginId: string,
    path: string,
    openSpan: ReturnType<typeof timelineSpanStart>
): void {
    const normalizedPath =
        sourcePluginId === 'cloud' && path.startsWith('cloud://')
            ? path.slice('cloud://'.length)
            : path;
    const fileUri = createFileUri(sourcePluginId, normalizedPath);
    syncEditorFileState(fileUri, 'file_opened');
    timelineSpanEnd(openSpan);
}

/**
 * Open the font that this window kept before it reloaded as main, without
 * the file at `path`: saving it asks where to. False when parts of the font
 * are only in that file.
 */
function openHandoverWithoutFile(handover: FontHandover, path: string) {
    const font = readFontHandover(handover);
    if (!font.isComplete) return false;
    window.dispatchEvent(
        new CustomEvent('fontLoaded', {
            detail: {
                path: path.split('/').pop(),
                sourcePlugin:
                    pluginRegistry.get('disk') ?? pluginRegistry.get('memory'),
                ...fontHandoverDetail(handover, font)
            }
        })
    );
    return true;
}

/** The same for a font that was never saved, or whose file is forgotten. */
async function openHandoverWithoutDocument(path: string): Promise<boolean> {
    const id = diskDocumentIdFromPath(path);
    if (id && (await getDiskDocument(id))) return false;
    const handover = await loadFontHandover();
    return !!handover && openHandoverWithoutFile(handover, path);
}

async function openFont(
    path: string,
    fileHandle?: FileSystemFileHandle,
    options: OpenFontOptions = {}
) {
    const sourcePlugin =
        options.sourcePluginOverride || pluginRegistry.getDefault()!;

    if (isCurrentFontAlreadyOpen(path, sourcePlugin)) {
        return;
    }

    // Set loading cursor
    beginLoadingCursor();
    const openSpan = timelineSpanStart('font.open');
    timelineMark('font.open.requested');
    let handover: FontHandover | null = null;

    try {
        const sourcePluginId = sourcePlugin.getId();
        if (isFontOfUrl(sourcePluginId, path))
            handover = await loadFontHandover();
        const shouldHandleOpenPathEarly = shouldHandleOpenPathBeforeEditorReady(
            sourcePluginId,
            path
        );

        if (
            shouldHandleOpenPathEarly &&
            (await sourcePlugin.handleOpenPath(path))
        ) {
            finishHandledOpenPath(sourcePluginId, path, openSpan);
            return;
        }

        const pythonReadySpan = timelineSpanStart('font.open.waitForPython');
        const pythonReady = waitForPythonEnvironmentReady().finally(() => {
            timelineSpanEnd(pythonReadySpan);
        });

        const startTime = performance.now();
        console.log(`Opening font: ${path}`);
        const isReplacingOpenFont = !!window.fontManager?.currentFont;
        const sourceAdapter = sourcePlugin.getAdapter() as any;

        const directoryHandleForSource = diskDirectoryHandleOf(sourcePlugin);

        // Determine file extension
        const extension = path.split('.').pop()?.toLowerCase() || '';
        const isGlyphsPackage = extension === 'glyphspackage';
        const isUfoDirectory = extension === 'ufo';
        const isDesignspace = extension === 'designspace';

        let contents: string | Uint8Array | undefined;
        let packageEntries: Record<string, Uint8Array> | undefined;
        let projectEntries: Record<string, Uint8Array> | undefined;
        // What the source holds, recorded before conversion transfers the
        // buffers away, to tell external changes from Counterpunch's saves.
        const sourceSnapshot: SourceSnapshot = {};

        const readSpan = timelineSpanStart('font.open.readSource');
        try {
            if (isGlyphsPackage || isUfoDirectory || isDesignspace) {
                const { entries, state } = await readFolderSource(
                    sourceAdapter,
                    path,
                    isGlyphsPackage
                        ? 'glyphspackage'
                        : isUfoDirectory
                          ? 'ufo'
                          : 'designspace'
                );
                if (
                    isGlyphsPackage &&
                    (!entries['fontinfo.plist'] || !entries['order.plist'])
                ) {
                    throw new Error(
                        'Invalid .glyphspackage: missing fontinfo.plist or order.plist'
                    );
                }
                if (isGlyphsPackage) {
                    packageEntries = entries;
                } else {
                    projectEntries = entries;
                }
                sourceSnapshot.folderSource = state;
            } else {
                contents = await sourceAdapter.readFile(path);

                // For text-based formats (.babelfont is JSON), decode from UTF-8
                // For binary formats (.glyphs, .ufo, etc.), keep as Uint8Array - Python/Rust handles format detection
                if (
                    extension === 'babelfont' &&
                    contents instanceof Uint8Array
                ) {
                    contents = new TextDecoder('utf-8').decode(contents);
                }
                // All other formats: keep as Uint8Array for worker to handle
            }
            if (contents !== undefined) {
                sourceSnapshot.sourceFileHash = hashBytes(
                    typeof contents === 'string'
                        ? new TextEncoder().encode(contents)
                        : contents
                );
            }
        } finally {
            timelineSpanEnd(readSpan);
        }

        let babelfontJson = '';
        let localSparse:
            | {
                  bootstrap: LocalSparseBootstrapPayload;
                  initialGlyphs: Array<Record<string, unknown>>;
              }
            | undefined;

        // For non-.babelfont local files, parse into fontc-worker's FONT_CACHE
        // and stream only the core metadata + catalog + initial working set.
        if (extension !== 'babelfont') {
            const convertSpan = timelineSpanStart(
                'font.open.convertToBabelfont'
            );
            const useSparse =
                sourcePluginId !== 'cloud' && typeof Worker !== 'undefined';
            try {
                if (useSparse) {
                    console.log(
                        `Detected ${extension} format, opening sparse via Rust worker...`
                    );
                    const sparseResult = await runOpenFontWorkerWithRetry(
                        path,
                        extension,
                        contents,
                        packageEntries,
                        projectEntries,
                        sourcePlugin,
                        'sparse open',
                        'Sparse font open failed after retries',
                        requestOpenFontSparse
                    );
                    const bootstrap = buildLocalSparseBootstrap(sparseResult);
                    const initialText =
                        readUrlState().text ||
                        window.localStorage?.getItem('editor_text_buffer') ||
                        'Hamburgevons';
                    const initialNames = bootstrap.isSparse
                        ? computeLocalWorkingSetNames(
                              bootstrap,
                              [],
                              initialText,
                              false
                          )
                        : bootstrap.glyphOrder;
                    const initialGlyphs =
                        await fetchLocalSparseInitialGlyphs(initialNames);
                    localSparse = { bootstrap, initialGlyphs };
                } else {
                    console.log(
                        `Detected ${extension} format, converting via Rust...`
                    );
                    babelfontJson = await runOpenFontWorkerWithRetry(
                        path,
                        extension,
                        contents,
                        packageEntries,
                        projectEntries,
                        sourcePlugin,
                        'conversion',
                        'Font conversion failed after retries',
                        requestOpenFontConversion
                    );
                }
            } finally {
                timelineSpanEnd(convertSpan);
            }

            console.log(
                localSparse
                    ? `Successfully opened ${extension} via Rust sparse path (${localSparse.initialGlyphs.length}/${localSparse.bootstrap.glyphOrder.length} glyphs hydrated)`
                    : `Successfully converted ${extension} to babelfont format`
            );
        } else {
            // For .babelfont files, use contents directly (already a string)
            babelfontJson = contents as string;
        }

        await pythonReady;

        if (await sourcePlugin.handleOpenPath(path)) {
            finishHandledOpenPath(sourcePluginId, path, openSpan);
            return;
        }

        const endTime = performance.now();
        const duration = ((endTime - startTime) / 1000).toFixed(2);

        console.log(`Successfully opened font: ${path} (${duration}s)`);

        // Get file handle for disk plugin
        timelineMark('font.open.fontLoadedDispatch');
        let actualFileHandle = fileHandle;
        if (
            !actualFileHandle &&
            sourcePlugin.getId() === 'disk' &&
            directoryHandleForSource
        ) {
            actualFileHandle =
                (await (sourceAdapter as NativeAdapter).getFileHandle(path)) ??
                undefined;
        }

        const directoryHandle = directoryHandleForSource;

        queuePostOpenUiRefresh(path, {
            reloadLinkedWindows: isReplacingOpenFont
        });

        // Dispatch fontLoaded event to font manager
        window.dispatchEvent(
            new CustomEvent('fontLoaded', {
                detail: {
                    path: path,
                    babelfontJson: babelfontJson,
                    ...(localSparse ? { localSparse } : undefined),
                    ...(handover
                        ? fontHandoverDetail(
                              handover,
                              readFontHandover(handover),
                              localSparse
                          )
                        : undefined),
                    sourcePlugin,
                    fileHandle: actualFileHandle,
                    directoryHandle: directoryHandle,
                    sourceSnapshot
                }
            })
        );

        const unread =
            sourceSnapshot.folderSource &&
            describeUnread(sourceSnapshot.folderSource.unread);
        if (unread) showNotice(unread);

        // Update URL to reflect current file
        const pluginId = sourcePlugin.getId();
        const fileUri = createFileUri(pluginId, path);
        syncEditorFileState(fileUri, 'file_opened');
        window.stateManager?.syncUrlNow?.();

        timelineSpanEnd(openSpan);
    } catch (error: unknown) {
        timelineMark('font.open.failed');
        timelineSpanEnd(openSpan);
        console.error('Error opening font:', error);
        // Reset cursor on error
        endLoadingCursor();
        if (error instanceof GitHubRateLimitError) {
            throw error;
        }
        if (handover && openHandoverWithoutFile(handover, path)) {
            showNotice(
                `The font’s file couldn’t be opened (${getErrorMessage(error)}). This is the font as your windows had it: save it to a new file.`
            );
            return;
        }
        alert(`Error opening font: ${getErrorMessage(error)}`);
    }
}

function needsStripOwnedFontData(
    sourcePlugin: FilesystemPlugin | undefined,
    targetPluginId: string
): boolean {
    return (
        Boolean(sourcePlugin) &&
        sourcePlugin!.getId() !== targetPluginId &&
        typeof sourcePlugin!.stripOwnedFontData === 'function' &&
        sourcePlugin!.stripOwnedFontData !==
            FilesystemPlugin.prototype.stripOwnedFontData
    );
}

/**
 * Save As into a .ufo or .glyphspackage folder: the font then lives there and
 * is saved there file by file. Saving over an existing folder replaces the
 * files the format owns and leaves anything else in it alone.
 */
async function saveCurrentFontAsFolderSource(
    currentFont: NonNullable<typeof window.fontManager.currentFont>,
    plugin: FilesystemPlugin,
    targetPath: string,
    format: NonNullable<ReturnType<typeof folderSourceFormatForPath>>,
    targetExists: boolean
): Promise<void> {
    const adapter = plugin.getAdapter();
    const root = folderSourceRoot(targetPath, format);
    const existing = targetExists
        ? (await readFolderSource(adapter, targetPath, format)).state
        : new FolderSourceState(
              format === 'designspace'
                  ? {
                        format,
                        document: targetPath
                            .slice(root.length)
                            .replace(/^\/+/, ''),
                        ufoDirs: []
                    }
                  : format,
              {}
          );
    const previous = {
        path: currentFont.path,
        sourcePlugin: currentFont.sourcePlugin,
        fileHandle: currentFont.fileHandle,
        directoryHandle: currentFont.directoryHandle,
        folderSource: currentFont.folderSource,
        sourceFileHash: currentFont.sourceFileHash
    };
    existing.isOrigin =
        previous.path === targetPath &&
        previous.sourcePlugin === plugin &&
        previous.folderSource?.isOrigin === true;
    const stripOwned = needsStripOwnedFontData(
        previous.sourcePlugin,
        plugin.getId()
    )
        ? (data: unknown) => previous.sourcePlugin.stripOwnedFontData!(data)
        : undefined;
    if (
        (stripOwned &&
            (window.fontManager?.usesLocalSparseHydration?.() ??
                window.fontManager?.isLocalSparseFont?.())) ||
        window.fontManager?.isLinkedLocalSparseFont?.()
    ) {
        await window.fontManager.hydrateAllLocalGlyphs();
    }
    currentFont.path = targetPath;
    currentFont.sourcePlugin = plugin;
    currentFont.fileHandle = undefined;
    currentFont.directoryHandle = diskDirectoryHandleOf(plugin);
    currentFont.folderSource = existing;
    currentFont.sourceFileHash = undefined;
    try {
        await currentFont.save({ stripOwned, exclusive: true, isFull: true });
    } catch (error) {
        Object.assign(currentFont, previous);
        throw error;
    }
}

/** The directory handle a Disk plugin's adapter is rooted at. */
function diskDirectoryHandleOf(
    plugin: FilesystemPlugin
): FileSystemDirectoryHandle | undefined {
    if (plugin.getId() !== 'disk') {
        return undefined;
    }
    const adapter = plugin.getAdapter() as Partial<NativeAdapter>;
    return adapter.getDirectoryHandle?.() ?? undefined;
}

/**
 * Save the current font as `path` in `plugin`'s storage; that becomes the
 * font’s home. Used by the Save As dialog.
 */
export async function saveCurrentFontAs(
    plugin: FilesystemPlugin,
    path: string,
    options: {
        exists: boolean;
        /** For a Glyphs file or package: the file format version to save in. */
        glyphsVersion?: GlyphsFormatVersion;
    }
): Promise<void> {
    const currentFont = window.fontManager?.currentFont;
    if (!currentFont) {
        return;
    }
    if (isPartiallyLoadedFont()) {
        throw new Error(PARTIAL_FONT_SAVE_AS_MESSAGE);
    }
    const previousGlyphsVersion = currentFont.glyphsSaveVersion;
    if (options.glyphsVersion) {
        // Later saves keep the version; a package changing it is written whole.
        currentFont.glyphsSaveVersion = options.glyphsVersion;
    }
    try {
        // After any location picker: Save As to every destination.
        await currentFont.runExclusiveSave(() =>
            withLoadingCursor(() =>
                saveCurrentFontAsIn(currentFont, plugin, path, options)
            )
        );
    } catch (error) {
        currentFont.glyphsSaveVersion = previousGlyphsVersion;
        throw error;
    }
}

async function saveCurrentFontAsIn(
    currentFont: NonNullable<typeof window.fontManager.currentFont>,
    plugin: FilesystemPlugin,
    path: string,
    options: { exists: boolean }
): Promise<void> {
    const pluginId = plugin.getId();
    const previousSourcePluginId = currentFont.sourcePlugin?.getId?.();
    const adapter = plugin.getAdapter();
    await flushPendingEdits();
    if (
        pluginId === 'cloud' &&
        (window.fontManager?.usesLocalSparseHydration?.() ??
            window.fontManager?.isLocalSparseFont?.())
    ) {
        await window.fontManager.hydrateAllLocalGlyphs();
    }
    const targetFolderFormat = folderSourceFormatForPath(path);
    if (targetFolderFormat) {
        await saveCurrentFontAsFolderSource(
            currentFont,
            plugin,
            path,
            targetFolderFormat,
            options.exists
        );
    } else {
        await currentFont.documentState.runSave(async () => {
            const sourcePlugin = currentFont.sourcePlugin;
            const needsStripOwned = needsStripOwnedFontData(
                sourcePlugin,
                pluginId
            );
            let serializedFont: string | Uint8Array<ArrayBuffer>;
            if (
                pluginId !== 'cloud' &&
                !needsStripOwned &&
                window.fontManager?.isLocalSparseFont?.()
            ) {
                serializedFont = await serializeCachedLocalFontForSourceSave(
                    path,
                    currentFont.glyphsSaveVersion
                );
            } else {
                if (
                    (needsStripOwned &&
                        (window.fontManager?.usesLocalSparseHydration?.() ??
                            window.fontManager?.isLocalSparseFont?.())) ||
                    window.fontManager?.isLinkedLocalSparseFont?.()
                ) {
                    await window.fontManager.hydrateAllLocalGlyphs();
                }
                currentFont.syncJsonFromModel();
                let babelfontJson: BabelfontJsonSource =
                    currentFont.babelfontJsonSource();
                if (needsStripOwned) {
                    babelfontJson = JSON.stringify(
                        sourcePlugin.stripOwnedFontData!(
                            currentFont.serializedFontData()
                        )
                    );
                }
                serializedFont = await serializeFontForSourceSave(
                    path,
                    babelfontJson,
                    currentFont.glyphsSaveVersion
                );
            }
            if (pluginId === 'disk') {
                markManagedFileInternalWrite(pluginId, path);
            }
            try {
                await adapter.writeFile(path, serializedFont);
            } catch (error) {
                if (pluginId === 'disk') {
                    cancelManagedFileInternalWrite(pluginId, path);
                }
                throw error;
            }

            const nextFileHandle =
                pluginId === 'disk'
                    ? ((await (adapter as NativeAdapter).getFileHandle(path)) ??
                      undefined)
                    : undefined;
            await plugin.afterSave({
                fontName: currentFont.name,
                glyphs: null,
                fontLevel: true
            });

            currentFont.path = path;
            currentFont.sourcePlugin = plugin;
            currentFont.fileHandle = nextFileHandle;
            currentFont.directoryHandle = diskDirectoryHandleOf(plugin);
            currentFont.folderSource = undefined;
            currentFont.sourceFileHash = hashBytes(
                fileContentsBytes(serializedFont)
            );
            return true;
        });
    }
    if (previousSourcePluginId === 'cloud' && pluginId !== 'cloud') {
        window.cloudPlugin?.disconnectFromRoom?.();
    } else if (previousSourcePluginId === 'disk' && pluginId !== 'disk') {
        (
            pluginRegistry.get('disk') as DiskPlugin | undefined
        )?.detachDocument?.();
    }

    syncEditorFileState(createFileUri(pluginId, path), 'file_saved_as');

    await window.fontManager.updateFontDisplay();
    await window.fontManager.updateDirtyIndicator();
    window.saveButton?.updateButtonState?.();
}

/** Write `files` into `pluginId`'s storage, below `directory`. */
async function uploadFiles(
    files: File[] | FileList,
    options: { directory?: string | null; pluginId: string }
) {
    const targetPlugin = pluginRegistry.get(options.pluginId);
    if (!targetPlugin) {
        throw new Error(`Upload target plugin '${options.pluginId}' not found`);
    }
    const targetAdapter = targetPlugin.getAdapter();
    const basePath = options.directory || targetPlugin.getDefaultPath() || '/';
    const normalizedBasePath =
        basePath === '/' ? '/' : basePath.replace(/\/+$/, '') || '/';

    for (const file of files) {
        try {
            // A folder upload keeps its structure in webkitRelativePath.
            const relativePath = file.webkitRelativePath || file.name;
            const normalizedRelativePath = relativePath.replace(/^\/+/, '');
            const fullpath =
                normalizedBasePath === '/'
                    ? `/${normalizedRelativePath}`
                    : `${normalizedBasePath}/${normalizedRelativePath}`;
            const contents = await file.arrayBuffer();
            await targetAdapter.writeFile(fullpath, new Uint8Array(contents));
        } catch (error: unknown) {
            console.error(`Error uploading ${file.name}:`, error);
        }
    }
}

// Open the font the URL names, or start the way the URL asks.
document.addEventListener('DOMContentLoaded', () => {
    void ensureMemoryFilesystemReady();

    // Handle URL parameters for opening fonts in new tabs
    const urlParams = new URLSearchParams(window.location.search);
    const fileParam = urlParams.get('file');

    // Also support legacy format for backwards compatibility
    const legacyPluginId = urlParams.get('plugin');
    const legacyPath = urlParams.get('path');

    let pluginId: string | null = null;
    let fontPath: string | null = null;
    let githubHttpsUrl: string | null = null;

    // Try new format first
    if (fileParam) {
        if (/^https?:\/\//i.test(fileParam) && parseGitHubUrl(fileParam)) {
            pluginId = 'github';
            githubHttpsUrl = fileParam;
            console.log(`GitHub HTTPS URL param detected: ${fileParam}`);
        } else {
            const parsed = parseFileUri(fileParam);
            if (parsed) {
                pluginId = parsed.pluginId;
                fontPath = parsed.path;
                console.log(`URL file param detected: ${fileParam}`);
            }
        }
    } else if (legacyPluginId && legacyPath) {
        // Fall back to legacy format
        pluginId = legacyPluginId;
        fontPath = legacyPath;
        console.log(
            `Legacy URL params detected: plugin=${pluginId}, path=${fontPath}`
        );
    }

    // A font from this computer may need the user first (access, a
    // folder): the loading screen stays up until it is open.
    const releaseStartupHold =
        isLaunchWindow() || (pluginId === 'disk' && fontPath)
            ? holdLoadingScreen()
            : () => {};

    const launched = listenForLaunchedFiles(openFont);
    if (isLaunchWindow()) {
        void launched.finally(releaseStartupHold);
        return;
    }

    (async () => {
        const applyDefaultStartupText = () => {
            if (readUrlState().text || readUrlState().sparse === true) {
                return;
            }
            if (window.stateManager) {
                window.stateManager.editor_text_buffer = TOUR_SAMPLE_TEXT;
            }
            window.glyphCanvas?.textRunEditor?.setTextBuffer?.(
                TOUR_SAMPLE_TEXT
            );
        };

        // Cold start, and every fallback when a URL font cannot be opened,
        // opens a new empty font (File → New).
        const openDefaultStartupFont = async (reason: string) => {
            if (window.fontManager?.currentFont) {
                return;
            }
            await waitForFontEditorReady();
            console.log(reason);
            await window.fontManager?.handleNewFont?.();
        };

        // `?file=memory:///user/Fustat.glyphs` is the sample-font link (the
        // website's "Try a sample font"): Regular plus the sample text, unless
        // `?text=` or `?location=` say otherwise. Playwright (`?test=true`)
        // opens Fustat as-is.
        const openMemoryUrlFontFromUrl = async (path: string) => {
            const isSampleFont =
                path === TOUR_FUSTAT_PATH && !window.isTestMode?.();
            if (!isSampleFont) {
                await openMemoryUrlFont(path);
                return;
            }
            applyDefaultStartupText();
            armDefaultStartupRegularLocation();
            await openMemoryUrlFont(path);
            applyDefaultStartupText();
        };

        try {
            if (isLinkedPeerSnapshotSearch(window.location.search)) {
                beginLoadingCursor();
                const plugin = pluginId
                    ? (pluginRegistry.get(pluginId) ?? null)
                    : (pluginRegistry.get('disk') ??
                      pluginRegistry.get('memory') ??
                      null);
                window.dispatchEvent(
                    new CustomEvent('linkedWindowPeerOpen', {
                        detail: {
                            path: fontPath || 'untitled.babelfont',
                            sourcePlugin: plugin
                        }
                    })
                );
                return;
            }

            if (pluginId === 'memory' && fontPath) {
                try {
                    await openMemoryUrlFontFromUrl(fontPath);
                    if (window.fontManager?.currentFont) {
                        return;
                    }
                } catch (error: any) {
                    const errorMessage = error?.message || String(error);
                    alert(`Error opening file from URL:\n\n${errorMessage}`);
                    console.error(
                        'Failed to open memory font from URL params:',
                        error
                    );
                    await openDefaultStartupFont(
                        'URL font inaccessible; opening a new font'
                    );
                    return;
                }
            }

            if (pluginId === 'cloud' && fontPath) {
                let openedFromUrl = false;
                try {
                    const plugin = pluginRegistry.get('cloud');
                    if (!plugin || !plugin.isVisibleInUI()) {
                        alert(
                            `Error: File system plugin "cloud" not found.\n\nThe requested file cannot be loaded because the plugin is not available.`
                        );
                        console.error(
                            `Plugin 'cloud' is not available for URL param`
                        );
                    } else {
                        // Cloud open hydrates over HTTP before MemoryFS or the
                        // Python editor is required. Running above
                        // ensureMemoryFilesystemReady avoids stalling fresh
                        // BrowserContexts behind MemoryFS initialization.
                        window.cloudPlugin?.setPendingSparseHydration?.(
                            readUrlState().sparse === true ||
                                window.windowRole?.isLinkedWindow?.() === true
                        );
                        await openFont(
                            `cloud://${fontPath.replace(/^\/+/, '')}`,
                            undefined,
                            { sourcePluginOverride: plugin }
                        );
                        openedFromUrl = true;
                        // Limits and capabilities apply from the start.
                        void window.cloudPlugin
                            ?.checkEligibility?.()
                            .catch((error: unknown) => {
                                console.warn(
                                    'Cloud eligibility check after URL open failed:',
                                    error
                                );
                            });
                    }
                } catch (error: any) {
                    const errorMessage = error?.message || String(error);
                    (
                        window as Window & {
                            __urlFontOpenError?: string;
                        }
                    ).__urlFontOpenError = errorMessage;
                    console.error(
                        'Failed to open font from URL params:',
                        error
                    );
                    if (!window.isTestMode?.()) {
                        alert(
                            `Error opening file from URL:\n\n${errorMessage}`
                        );
                    }
                }

                if (
                    openedFromUrl ||
                    window.fontManager?.currentFont ||
                    window.isTestMode?.()
                ) {
                    return;
                }

                await ensureMemoryFilesystemReady();
                await openDefaultStartupFont(
                    'URL font inaccessible; opening a new font'
                );
                return;
            }

            await ensureMemoryFilesystemReady();

            // The launcher reopened a font from a window it couldn't reach:
            // that window steps aside, unless it has unsaved changes.
            const documentKey = documentKeyFromUrl();
            if (
                documentKey &&
                new URLSearchParams(window.location.search).has('takeover') &&
                !(await takeOverFromOtherWindow(documentKey))
            ) {
                showFontUnavailable(
                    'This font has unsaved changes in another window',
                    'Save it there first, then click it in the launcher again.'
                );
                return;
            }

            if (pluginId === 'disk' && fontPath) {
                if (await openHandoverWithoutDocument(fontPath)) return;
                await openDiskDocumentFromUrl(fontPath, openFont);
                return;
            }

            // Open GitHub fonts directly (even without signing in for public
            // repos), including full https://github.com/… URLs (branches with
            // slashes, PRs, commits, tags, folders, or whole repos). If a rate
            // limit hits, offer to sign in and retry.
            const githubPlugin =
                pluginId === 'github'
                    ? (pluginRegistry.get('github') as GitHubPlugin | null)
                    : null;
            if (githubPlugin && (fontPath || githubHttpsUrl)) {
                const openGitHubFromUrl = async (): Promise<void> => {
                    const resolvedPath = githubHttpsUrl
                        ? await resolveGitHubUrlForOpen(
                              githubHttpsUrl,
                              githubPlugin
                          )
                        : fontPath;
                    if (!resolvedPath) {
                        showFontUnavailable(
                            'No font selected',
                            'Choose a font from the launcher or reopen the link to pick one.'
                        );
                        return;
                    }
                    const ready = waitForUrlOpenFontReady(resolvedPath);
                    await openFont(resolvedPath, undefined, {
                        sourcePluginOverride: githubPlugin
                    });
                    await ready;
                };
                const reportGitHubOpenFailure = (
                    logMessage: string,
                    err: unknown
                ) => {
                    console.error(logMessage, err);
                    showFontUnavailable(
                        'This font couldn’t be opened from GitHub',
                        getErrorMessage(err)
                    );
                };
                try {
                    await openGitHubFromUrl();
                } catch (error: unknown) {
                    if (
                        error instanceof GitHubRateLimitError &&
                        (await showGitHubRateLimitDialog(error))
                    ) {
                        await githubPlugin.refresh();
                        try {
                            await openGitHubFromUrl();
                            return;
                        } catch (retryError: unknown) {
                            reportGitHubOpenFailure(
                                'Failed to open GitHub font after sign-in:',
                                retryError
                            );
                            return;
                        }
                    }
                    reportGitHubOpenFailure(
                        'Failed to open GitHub font from URL params:',
                        error
                    );
                }
                return;
            }

            if (pluginId && fontPath) {
                let openedFromUrl = false;

                try {
                    // Check if plugin exists
                    const plugin = pluginRegistry.get(pluginId);
                    if (!plugin || !plugin.isVisibleInUI()) {
                        alert(
                            `Error: File system plugin "${pluginId}" not found.\n\nThe requested file cannot be loaded because the plugin is not available.`
                        );
                        console.error(
                            `Plugin '${pluginId}' is not available for URL param`
                        );
                    } else {
                        const exists = await plugin
                            .getAdapter()
                            .fileExists(fontPath);
                        if (!exists) {
                            if (
                                missingFontUrlAction(pluginId) ===
                                'default-font'
                            ) {
                                console.warn(
                                    `Memory font not found: ${fontPath}; opening a new font`
                                );
                                await openDefaultStartupFont(
                                    'URL memory font missing'
                                );
                                return;
                            }
                            alert(
                                `Error: File not found at "${fontPath}" in "${plugin.getName()}" plugin.\n\nThe requested file does not exist or is not accessible.`
                            );
                            console.error(`File not found: ${fontPath}`);
                        } else {
                            const urlOpenReadyPromise =
                                waitForUrlOpenFontReady(fontPath);
                            await openFont(fontPath, undefined, {
                                sourcePluginOverride: plugin
                            });
                            await urlOpenReadyPromise;
                            openedFromUrl = true;
                        }
                    }
                } catch (error: any) {
                    const errorMessage = error?.message || String(error);
                    (
                        window as Window & {
                            __urlFontOpenError?: string;
                        }
                    ).__urlFontOpenError = errorMessage;
                    console.error(
                        'Failed to open font from URL params:',
                        error
                    );
                    if (!window.isTestMode?.()) {
                        alert(
                            `Error opening file from URL:\n\n${errorMessage}`
                        );
                    }
                }

                if (openedFromUrl || window.fontManager?.currentFont) {
                    return;
                }

                if (pluginId === 'cloud' && window.isTestMode?.()) {
                    return;
                }

                // URL pointed at an inaccessible file — keep the alert above,
                // then open the same default sample font as a cold start.
                await openDefaultStartupFont(
                    'URL font inaccessible; opening a new font'
                );
                return;
            }

            // A new font (File → New, the launcher's New font). Tests start
            // with one too.
            if (
                new URLSearchParams(window.location.search).has('new') ||
                window.isTestMode?.()
            ) {
                await openDefaultStartupFont('Starting a new font');
                return;
            }

            // No font asked for: this window becomes the launcher, keeping
            // the campaign it was opened with.
            window.location.replace(`launcher.html${campaignQuery()}`);
        } catch (error: any) {
            console.error('Failed during startup font open:', error);
            try {
                await openDefaultStartupFont(
                    'Startup font open failed; opening a new font'
                );
            } catch (fallbackError) {
                console.error(
                    'Failed to open default startup font:',
                    fallbackError
                );
            }
        } finally {
            releaseStartupHold();
        }
    })();
});

// A font opened from this computer follows outside changes to its files.
window.addEventListener('diskFilesChanged', (event: Event) => {
    const detail = (event as CustomEvent).detail || {};
    const changedPaths = extractManagedChangedPaths({
        pluginId: 'disk',
        source: 'file-system-observer',
        records: detail.records || []
    });

    const internallyWrittenPaths = new Set(
        consumeManagedFileInternalWritePaths('disk', changedPaths)
    );
    const reloadablePaths = changedPaths.filter(
        (path) => !internallyWrittenPaths.has(path)
    );

    // Debounced, targeted by the changed paths.
    for (const changedPath of reloadablePaths) {
        pendingDiskChangePaths.add(changedPath);
    }
    if (diskFontReloadDebounceTimer !== null) {
        window.clearTimeout(diskFontReloadDebounceTimer);
    }
    diskFontReloadDebounceTimer = window.setTimeout(() => {
        diskFontReloadDebounceTimer = null;
        const pathsToProcess = Array.from(pendingDiskChangePaths);
        pendingDiskChangePaths.clear();
        void handleCurrentFontDiskChanges(pathsToProcess);
    }, 400);
});

// fontReady fires after fontManager.loadFont completes and currentFont is set.
window.addEventListener('fontReady', () => {
    const fontReadyFileStateSpanId = timelineSpanStart(
        'fontFiles.fontReadySync'
    );
    try {
        syncEditorFileStateFromCurrentFont();
    } finally {
        timelineSpanEnd(fontReadyFileStateSpanId);
    }
});

window.addEventListener('cloudAssetLocalizedToMemory', () => {
    syncEditorFileStateFromCurrentFont();
});

window.uploadFiles = uploadFiles;
window.openFont = openFont;
(window as any).parseFileUri = parseFileUri;
(window as any).pluginRegistry = pluginRegistry;
