import {
    awaitStableWorkerState,
    fontCompilation,
    fullFontCompilation
} from './font-compilation';
import { seedCompilerFromCommittedFont } from './committed-font-seed';
import { del, get, set } from 'idb-keyval';
import { fontDestinationPluginManager } from './font-destination-plugin-manager';
import { postBinaryFontExportMessage } from './binary-font-export-message';
import { prepareCompileFilters } from './compile-filter-host';
import { getErrorMessage } from './type-guards';
import { Logger } from './logger';
import { toTransferableArrayBuffer } from './transferable-bytes';
import { showProceedDialog } from './ui/confirm-dialog';
import { isSameEntry } from './font-windows/file-access';
import { flushPendingEdits, requireNoKnownMissingEdits } from './pending-edits';

const console = new Logger('BinaryFontExport');

type SaveFilePickerOptions = {
    suggestedName: string;
    types: Array<{
        description: string;
        accept: Record<string, string[]>;
    }>;
};

type SaveFilePickerWindow = Window & {
    showSaveFilePicker?: (
        options: SaveFilePickerOptions
    ) => Promise<FileSystemFileHandle>;
};

type ExportedBinaryFontMetadata = {
    byteLength: number;
    changeVersion: number;
    filename: string;
    format: 'ttf';
    mimeType: 'font/ttf';
    timeTakenMs: number;
};

type CurrentFont = {
    documentState: { changeVersion: number };
    path?: string;
    sourcePlugin?: {
        getId?: () => string;
    };
} & object;

type WritableFileSystemHandle = FileSystemFileHandle & {
    remove?: () => Promise<void>;
    queryPermission?: (options: {
        mode: 'readwrite';
    }) => Promise<PermissionState>;
    requestPermission?: (options: {
        mode: 'readwrite';
    }) => Promise<PermissionState>;
};

let destination: {
    storageKey: string | null;
    handle: FileSystemFileHandle;
} | null = null;
let exportInProgress = false;
let exportFeedbackReset: (() => void) | null = null;

/** Return the active font or stop export before it touches the file system. */
function getCurrentFont(): CurrentFont {
    const currentFont = window.fontManager?.currentFont;
    if (!currentFont) {
        throw new Error('Open a font before exporting a binary font.');
    }
    return currentFont;
}

function getSuggestedFilename(path: string | undefined): string {
    const sourceName = path?.split('/').pop() || 'font';
    const dotIndex = sourceName.lastIndexOf('.');
    const baseName = dotIndex > 0 ? sourceName.slice(0, dotIndex) : sourceName;
    return `${baseName || 'font'}.ttf`;
}

/** Build the stable plugin-qualified URI used to retain an export destination. */
function getExportDestinationStorageKey(
    currentFont: CurrentFont
): string | null {
    const pluginId = currentFont.sourcePlugin?.getId?.();
    if (!pluginId || !currentFont.path) {
        return null;
    }

    const pluginPrefix = `${pluginId}://`;
    const sourcePath = currentFont.path.startsWith(pluginPrefix)
        ? currentFont.path.slice(pluginPrefix.length)
        : currentFont.path;
    return `${pluginId}:///${sourcePath.replace(/^\/+/, '')}`;
}

/** Check or request permission before reusing a restored destination handle. */
async function canWriteToDestination(
    handle: FileSystemFileHandle
): Promise<boolean> {
    const writableHandle = handle as WritableFileSystemHandle;
    if (!writableHandle.queryPermission || !writableHandle.requestPermission) {
        return true;
    }

    const permission = await writableHandle.queryPermission({
        mode: 'readwrite'
    });
    if (permission === 'granted') {
        return true;
    }

    return (
        (await writableHandle.requestPermission({ mode: 'readwrite' })) ===
        'granted'
    );
}

/**
 * The save picker creates the file, or empties the one the user chose to
 * replace, before there is a font to write. Remove what an export that then
 * stopped would leave behind: an empty file that looks like a font. A file
 * that this font was exported to before stays. For any other, nothing tells
 * whether it is new, so the returned text for the user says what happened.
 */
async function cleanUpEmptyFile(
    handle: FileSystemFileHandle,
    storageKey: string | null
): Promise<string> {
    try {
        if ((await handle.getFile()).size > 0) return '';
        const earlier = storageKey
            ? await get<FileSystemFileHandle>(storageKey)
            : undefined;
        const { remove } = handle as WritableFileSystemHandle;
        if (!remove || (await isSameEntry(handle, earlier)))
            return `“${handle.name}” is empty now, because the browser empties a file as soon as you choose it. Export again to fill it.`;
        await remove.call(handle);
        return `“${handle.name}” was removed, because the browser empties a file as soon as you choose it. If it held an earlier export, export again to replace it.`;
    } catch (error: unknown) {
        console.warn(
            'Could not remove the empty export:',
            getErrorMessage(error)
        );
        return `“${handle.name}” may be empty now. Export again to fill it.`;
    }
}

/** Remove an unusable cached destination from memory and durable storage. */
async function forgetExportDestination(
    storageKey: string | null
): Promise<void> {
    if (destination?.storageKey === storageKey) {
        destination = null;
    }
    if (!storageKey) {
        return;
    }

    try {
        await del(storageKey);
    } catch (error: unknown) {
        console.warn(
            'Could not clear export destination:',
            getErrorMessage(error)
        );
    }
}

/** Cache a successful destination in memory and retain its handle across reloads. */
async function rememberExportDestination(
    storageKey: string | null,
    handle: FileSystemFileHandle
): Promise<void> {
    if (!storageKey) {
        destination = null;
        return;
    }
    destination = { storageKey, handle };

    try {
        await set(storageKey, handle);
    } catch (error: unknown) {
        console.warn(
            'Could not persist export destination:',
            getErrorMessage(error)
        );
    }
}

/** Restore the cached destination for the active source URI when it remains writable. */
async function getExportDestinationForFont(
    currentFont: CurrentFont
): Promise<FileSystemFileHandle | null> {
    const storageKey = getExportDestinationStorageKey(currentFont);
    if (storageKey !== null && destination?.storageKey === storageKey) {
        return destination.handle;
    }
    destination = null;

    if (!storageKey) {
        return null;
    }

    try {
        const handle = await get<FileSystemFileHandle>(storageKey);
        if (!handle) {
            return null;
        }
        if (!(await canWriteToDestination(handle))) {
            await forgetExportDestination(storageKey);
            return null;
        }

        destination = { storageKey, handle };
        return handle;
    } catch (error: unknown) {
        console.warn(
            'Could not restore export destination:',
            getErrorMessage(error)
        );
        return null;
    }
}

async function chooseDestination(
    suggestedName: string
): Promise<FileSystemFileHandle | null> {
    const picker = (window as SaveFilePickerWindow).showSaveFilePicker;
    if (!picker) {
        throw new Error(
            'Binary font export requires a browser with the File System Access API.'
        );
    }

    try {
        return await picker({
            suggestedName,
            types: [
                {
                    description: 'TrueType font',
                    accept: { 'font/ttf': ['.ttf'] }
                }
            ]
        });
    } catch (error: unknown) {
        if (error instanceof DOMException && error.name === 'AbortError') {
            return null;
        }
        throw error;
    }
}

async function compileFullFont(): Promise<{
    bytes: Uint8Array;
    changeVersion: number;
    filename: string;
    timeTakenMs: number;
}> {
    const fontManager = window.fontManager;
    getCurrentFont();

    await awaitStableWorkerState(
        {
            awaitWorkerDocumentSync: () =>
                typeof fontCompilation.awaitWorkerDocumentReadyForCompile ===
                'function'
                    ? fontCompilation.awaitWorkerDocumentReadyForCompile()
                    : fontCompilation.awaitWorkerDocumentSync(),
            hasWorkerCacheDocument: () =>
                fontCompilation.hasWorkerCacheDocument(),
            getWorkerCacheUpdatePromise: () =>
                fontManager.workerCacheUpdatePromise,
            getFontRevisionKey: () => {
                const activeFont = fontManager.currentFont;
                return `${activeFont?.path ?? ''}\u0000${activeFont?.documentState.changeVersion ?? ''}`;
            }
        },
        {
            unavailable:
                'Binary font export is unavailable until the compiler worker is ready.',
            notReady:
                'Binary font export requires the current font to finish synchronizing to the compiler worker.',
            unstable:
                'Binary font export could not stabilize the current font revision. Retry after editing settles.'
        }
    );

    const currentFont = getCurrentFont();
    const changeVersion = currentFont.documentState.changeVersion;
    const filename = getSuggestedFilename(currentFont.path);
    const seedMessages = {
        unavailable:
            'Binary font export is unavailable until the compiler worker is ready.',
        noSnapshot:
            'Binary font export could not snapshot the committed font state.'
    };

    const MAX_RESET_RETRIES = 3;
    try {
        for (let attempt = 0; attempt < MAX_RESET_RETRIES; attempt++) {
            await seedCompilerFromCommittedFont(
                fontManager,
                fullFontCompilation,
                seedMessages
            );
            const compileFilters = await prepareCompileFilters(null);
            const hasFilterDrawingUpdates =
                compileFilters.drawingUpdates.length > 0;
            let overlayApplied = false;
            try {
                // CW-230: A concurrent CT-186 reset during `prepareCompileFilters`
                // leaves `fullFontCompilation` cleanly `'unseeded'`. Re-seed from
                // the post-rebaseline state before applying overlays / compiling;
                // never retry `'poisoned'`.
                if (
                    fullFontCompilation.workerDocCacheState?.kind ===
                        'unseeded' &&
                    attempt + 1 < MAX_RESET_RETRIES
                ) {
                    continue;
                }
                if (hasFilterDrawingUpdates) {
                    await fullFontCompilation.sendMessage({
                        type: 'applyPreviewDrawingOverlay',
                        layerUpdates: compileFilters.drawingUpdates,
                        changedGlyphs: compileFilters.drawingUpdates.map(
                            (update) => update.glyphName
                        ),
                        nonGlyphChangeHints: [],
                        invalidateLayoutClosure: true
                    });
                    overlayApplied = true;
                }
                fullFontCompilation.setCompileFeatureOverlay(
                    compileFilters.features || ''
                );

                const compiled = hasFilterDrawingUpdates
                    ? await fullFontCompilation.compileCached(
                          'user',
                          filename,
                          {
                              applyPreviewOverlay: true
                          }
                      )
                    : await fullFontCompilation.compileCached('user', filename);
                return {
                    bytes: compiled.result,
                    changeVersion,
                    filename: compiled.filename || filename,
                    timeTakenMs: compiled.time_taken
                };
            } catch (error) {
                if (
                    fullFontCompilation.workerDocCacheState?.kind ===
                        'unseeded' &&
                    attempt + 1 < MAX_RESET_RETRIES
                ) {
                    continue;
                }
                throw error;
            } finally {
                fullFontCompilation.setCompileFeatureOverlay('');
                if (overlayApplied) {
                    await fullFontCompilation
                        .sendMessage({ type: 'clearPreviewDrawingOverlay' })
                        .catch(() => undefined);
                }
            }
        }
        throw new Error(
            'Binary font export could not keep the compiler worker seeded across concurrent room rebaselines. Retry after syncing settles.'
        );
    } finally {
        fullFontCompilation.releaseIsolatedWorker?.();
    }
}

function getDirtyIndicator(): HTMLElement | null {
    return document.getElementById('file-dirty-indicator');
}

function beginExportFeedback(): (() => void) | null {
    const dirtyIndicator = getDirtyIndicator();
    if (!dirtyIndicator) {
        return null;
    }

    const wasVisible = dirtyIndicator.classList.contains('visible');
    dirtyIndicator.classList.add('visible', 'exporting');

    return () => {
        dirtyIndicator.classList.remove('exporting');
        if (!wasVisible) {
            dirtyIndicator.classList.remove('visible');
        }
    };
}

/**
 * Block an export with no glyphs and let the user decide on a partial one.
 * Sparse cloud sessions compile only the glyphs they have loaded.
 */
async function confirmExportableGlyphs(): Promise<boolean> {
    const { resident, total } = window.fontManager.getGlyphResidency();
    if (resident === 0) {
        throw new Error('The font has no glyphs to export.');
    }
    if (resident >= total) {
        return true;
    }
    return showProceedDialog(
        'Export partial font',
        `Only ${resident} of ${total} glyphs are loaded in this session. The exported font will contain just these glyphs.`
    );
}

async function runBinaryFontExport(
    alwaysChooseDestination: boolean
): Promise<void> {
    if (exportInProgress) {
        return;
    }

    exportInProgress = true;
    exportFeedbackReset?.();
    exportFeedbackReset = beginExportFeedback();
    let emptyFile: FileSystemFileHandle | null = null;
    let storageKey: string | null = null;
    let message = '';
    try {
        const currentFont = getCurrentFont();
        storageKey = getExportDestinationStorageKey(currentFont);
        const assertActiveFontUnchanged = (phase: string) => {
            const activeFont = window.fontManager?.currentFont;
            const sameFont =
                !!activeFont &&
                (storageKey !== null
                    ? getExportDestinationStorageKey(activeFont) === storageKey
                    : activeFont === currentFont);
            if (!sameFont) {
                throw new Error(`The active font changed while ${phase}.`);
            }
        };

        // The browser opens the save picker only for a few seconds after the
        // user’s click, so whatever takes time comes after it. A font from
        // this computer loads all its glyphs then, so there is nothing to
        // ask before.
        const loadsEveryGlyph =
            window.fontManager.usesLocalSparseHydration?.() === true;
        if (!loadsEveryGlyph && !(await confirmExportableGlyphs())) {
            return;
        }
        assertActiveFontUnchanged('preparing export');
        // Choosing a file empties it, so stop before that if possible.
        requireNoKnownMissingEdits();
        const previousDestination = alwaysChooseDestination
            ? null
            : await getExportDestinationForFont(currentFont);
        const handle = previousDestination
            ? previousDestination
            : await chooseDestination(getSuggestedFilename(currentFont.path));
        if (!handle) {
            return;
        }
        if (!previousDestination) emptyFile = handle;
        assertActiveFontUnchanged('choosing an export destination');

        await flushPendingEdits();
        await window.fontManager.hydrateAllLocalGlyphs?.();
        assertActiveFontUnchanged('preparing export');
        if (loadsEveryGlyph && !(await confirmExportableGlyphs())) {
            return;
        }

        const compiled = await compileFullFont();
        assertActiveFontUnchanged('exporting the binary font');
        try {
            const writable = await handle.createWritable();
            try {
                const writeBuffer = toTransferableArrayBuffer(compiled.bytes);
                await writable.write(writeBuffer);
                await writable.close();
                emptyFile = null;
            } catch (writeError: unknown) {
                await writable.abort?.().catch(() => undefined);
                throw writeError;
            }
        } catch (error: unknown) {
            if (previousDestination) {
                await forgetExportDestination(storageKey);
            }
            throw error;
        }

        await rememberExportDestination(storageKey, handle);

        const metadata: ExportedBinaryFontMetadata = {
            byteLength: compiled.bytes.byteLength,
            changeVersion: compiled.changeVersion,
            filename: handle.name || compiled.filename,
            format: 'ttf',
            mimeType: 'font/ttf',
            timeTakenMs: compiled.timeTakenMs
        };
        postBinaryFontExportMessage(window, compiled.bytes, metadata);
        fontDestinationPluginManager.deliverExportedFont(
            compiled.bytes,
            metadata
        );
        console.log('Exported binary font:', metadata.filename);
    } catch (error: unknown) {
        const reason = getErrorMessage(error);
        console.error('Binary font export failed:', reason);
        message = `Unable to export binary font: ${reason}`;
    } finally {
        if (emptyFile)
            message = [message, await cleanUpEmptyFile(emptyFile, storageKey)]
                .filter(Boolean)
                .join('\n\n');
        if (message) window.alert(message);
        exportFeedbackReset?.();
        exportFeedbackReset = null;
        exportInProgress = false;
    }
}

export function exportBinaryFont(): Promise<void> {
    return runBinaryFontExport(false);
}

export function exportBinaryFontAs(): Promise<void> {
    return runBinaryFontExport(true);
}
