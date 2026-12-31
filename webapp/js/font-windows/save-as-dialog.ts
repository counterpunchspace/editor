// File → Save As: name, format and where to save. "This computer" asks for
// the place with the system pickers; Cloud and Browser storage save by name;
// GitHub saves into the repository and folder chosen here.

import { Logger } from '../logger';
import { MissingEditsError } from '../missing-edits';
import {
    flushPendingEdits,
    requireNoKnownMissingEdits,
    type SaveOutcome
} from '../pending-edits';
import type { OpenedFont } from '../font-manager';
import { pluginRegistry } from '../filesystem-plugins/registry';
import type { DiskPlugin } from '../filesystem-plugins/plugins/disk-plugin';
import type { GitHubPlugin } from '../filesystem-plugins/plugins/github-plugin';
import {
    parseGitHubAdapterPath,
    parseRepositorySpec,
    repositoryLabel,
    type GitHubRepository,
    type GitHubRepositorySpec
} from '../github/github-session';
import type { FilesystemPlugin } from '../filesystem-plugins/filesystem-plugin';
import {
    saveCurrentFontAs,
    syncEditorFileStateFromCurrentFont
} from '../font-files';
import {
    FONT_FORMATS,
    baseNameOf,
    fontFormatKind,
    fontFormatOf,
    splitFontFileName,
    type FontFormatKey
} from './font-formats';
import {
    rememberFolder,
    upsertDiskDocument,
    type DiskDocument
} from './document-store';
import { diskDocumentKey } from './disk-documents';
import {
    isAbortError,
    emptiedFileNote,
    showDirectoryPicker,
    showSaveFilePicker,
    supportsFileAccess
} from './file-access';
import { documentOpenState } from './window-registry';
import {
    CLOUD_UNREACHABLE_NOTE,
    chooseSaveDestination,
    cloudEligibilityRefusal,
    cloudStateWithWarning,
    type CloudSaveEligibility,
    type CloudSaveWarning,
    type CloudState,
    type SaveDestination
} from './save-destination';
import {
    escapeHtml,
    icon,
    openDialog,
    reportError,
    showNotice
} from './dialogs';
import {
    isPartiallyLoadedFont,
    PARTIAL_FONT_SAVE_AS_MESSAGE
} from '../font-files';
import { withLoadingCursor } from '../loading-cursor';
import {
    glyphsFormatVersionOf,
    type GlyphsFormatVersion
} from '../font-manager';

const console = new Logger('FontWindows');

/**
 * The last destination and format a new font was saved with.
 * Values: `disk` | `cloud` | `browser`, and a format key such as `glyphs`.
 */
const LAST_DESTINATION_KEY = 'saveAsLastDestination';
const LAST_FORMAT_KEY = 'saveAsLastFormat';
/** The Glyphs file format version last saved in: `3` or `4`. */
const LAST_GLYPHS_VERSION_KEY = 'saveAsLastGlyphsVersion';

/** The formats with a Glyphs file format version to choose. */
function isGlyphsFormat(format: FontFormatKey): boolean {
    return format === 'glyphs' || format === 'glyphspackage';
}

/**
 * The Glyphs version to offer: the one the font saves in, else the one
 * last chosen, else Glyphs 3, which both Glyphs 3 and 4 open.
 */
function defaultGlyphsVersion(): GlyphsFormatVersion {
    const font = window.fontManager?.currentFont;
    const own =
        font?.glyphsSaveVersion ?? glyphsFormatVersionOf(font?.babelfontData);
    if (own) return own;
    return readSetting(LAST_GLYPHS_VERSION_KEY) === '4' ? 4 : 3;
}

const WRITABLE_FORMATS = (Object.keys(FONT_FORMATS) as FontFormatKey[]).filter(
    (key) => FONT_FORMATS[key].writable
);

function readSetting(key: string): string | null {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

function writeSetting(key: string, value: string): void {
    try {
        localStorage.setItem(key, value);
    } catch {
        // Storage may be unavailable; the defaults still work.
    }
}

function plugin<T extends FilesystemPlugin>(id: string): T | null {
    const found = pluginRegistry.get(id);
    return found && found.getId() === id ? (found as T) : null;
}

type CloudPluginLike = FilesystemPlugin & {
    handleSaveAs(name: string): Promise<boolean>;
    checkEligibility?: (options?: {
        fresh?: boolean;
    }) => Promise<CloudSaveEligibility | null>;
    getSaveAsBlocker?: () => Promise<{ note: string; title: string } | null>;
    getCurrentSaveAsWarningState?: () => Promise<CloudSaveWarning | null>;
};

/** The GitHub choice: whether a save can go there, its note, and where. */
type GitHubState = {
    available: boolean;
    note: string;
    repositories: GitHubRepository[];
};

async function githubState(): Promise<GitHubState> {
    const github = plugin<GitHubPlugin>('github');
    if (!github) {
        return {
            available: false,
            note: 'Not available in this version',
            repositories: []
        };
    }
    try {
        const [availability, repositories] = await Promise.all([
            github.saveAvailability(),
            github.repositoriesForSave()
        ]);
        return { ...availability, repositories };
    } catch (error) {
        console.warn('GitHub save check failed', error);
        return {
            available: false,
            note: 'GitHub isn’t available right now',
            repositories: []
        };
    }
}

/** The current font's repository and folder, when it came from GitHub. */
function currentGitHubPlace(): { label: string; folder: string } | null {
    const font = window.fontManager?.currentFont;
    if (font?.sourcePlugin?.getId?.() !== 'github') return null;
    const parsed = parseGitHubAdapterPath(font.path);
    if (!parsed) return null;
    const parts = parsed.relative.split('/').filter(Boolean);
    return {
        label: repositoryLabel(parsed),
        folder: parts.slice(0, -1).join('/')
    };
}

/**
 * Whether the cloud can take this font, the same rules as the editor's.
 * Every reason a cloud save would be refused is found here, so the Cloud
 * choice is disabled before the user picks it.
 */
async function cloudState(): Promise<CloudState> {
    const cloud = plugin<CloudPluginLike>('cloud');
    if (!cloud || !cloud.isVisibleInUI()) {
        return { available: false, note: 'Not available in this version' };
    }
    const auth = window.authManager;
    if (navigator.onLine === false) {
        return { available: false, note: 'You’re offline' };
    }
    if (!auth?.isAuthenticated?.()) {
        return auth?.lastAuthCheckUnreachable
            ? { available: false, note: CLOUD_UNREACHABLE_NOTE }
            : { available: false, note: 'Log in to save to the cloud' };
    }
    // Fresh: the number of fonts owned changes with every save and delete.
    const eligibility = await cloud
        .checkEligibility?.({ fresh: true })
        .catch(() => null);
    const refused = cloudEligibilityRefusal(eligibility ?? null);
    if (refused) return refused;
    const blocker = await cloud.getSaveAsBlocker?.().catch(() => null);
    if (blocker) {
        return { available: false, note: blocker.note, blocked: blocker.title };
    }
    try {
        const warning = await cloud.getCurrentSaveAsWarningState?.();
        return cloudStateWithWarning(eligibility ?? null, warning ?? null);
    } catch (error) {
        // The save reads the font the same way and would fail the same way.
        console.warn('Cloud save check failed', error);
        return {
            available: false,
            note: 'This font can’t be saved to the cloud',
            blocked: error instanceof Error ? error.message : String(error)
        };
    }
}

function currentDestination(): SaveDestination | null {
    const id = window.fontManager?.currentFont?.sourcePlugin?.getId?.();
    if (id === 'disk') return 'disk';
    if (id === 'cloud') return 'cloud';
    if (id === 'github') return 'github';
    if (id === 'memory') return 'browser';
    return null;
}

function defaultDestination(
    cloud: CloudState,
    github: GitHubState
): SaveDestination {
    return chooseSaveDestination(
        currentDestination(),
        readSetting(LAST_DESTINATION_KEY),
        {
            fileAccess: supportsFileAccess,
            cloud: cloud.available,
            github: github.available
        }
    );
}

function defaultNameAndFormat(): { name: string; format: FontFormatKey } {
    const font = window.fontManager?.currentFont;
    // A new font only has a placeholder path until it is saved.
    const isNew = window.counterpunchWindows?.documentKey?.startsWith('new://');
    const fileName = isNew ? '' : (font?.path?.split('/').pop() ?? '');
    const format = fontFormatOf(fileName);
    if (format && FONT_FORMATS[format].writable) {
        return { name: baseNameOf(fileName), format };
    }
    const last = readSetting(LAST_FORMAT_KEY) as FontFormatKey | null;
    return {
        name: font?.name || 'Untitled',
        format: last && WRITABLE_FORMATS.includes(last) ? last : 'glyphs'
    };
}

// --- Saving -------------------------------------------------------------

/** Ask where on this computer to save; returns the font's new document. */
async function chooseDiskLocation(
    fileName: string,
    format: FontFormatKey
): Promise<{ doc: DiskDocument; exists: boolean }> {
    const startIn = (diskPlugin()?.document?.parent ??
        diskPlugin()?.document?.handle ??
        'documents') as FileSystemHandle | 'documents';
    if (fontFormatKind(format) === 'file') {
        const { ext, label } = FONT_FORMATS[format];
        const handle = await showSaveFilePicker({
            id: 'cp-save',
            suggestedName: fileName,
            startIn,
            types: [
                {
                    description: label,
                    accept: { 'application/octet-stream': [ext] }
                }
            ]
        });
        const doc = await upsertDiskDocument({
            name: handle.name,
            format: fontFormatOf(handle.name) ?? format,
            handle
        });
        return { doc, exists: false };
    }
    // Packages and .designspace: there is no "save a folder" picker, so the
    // user picks the folder to save into and the font is created inside.
    const folder = await showDirectoryPicker({
        id: 'cp-save',
        mode: 'readwrite',
        startIn
    });
    await rememberFolder(folder);
    const isPackage = fontFormatKind(format) === 'package';
    const exists = await entryExists(folder, fileName, isPackage);
    if (
        exists &&
        !confirm(
            `“${fileName}” already exists in “${folder.name}”. Replace it?`
        )
    ) {
        throw new DOMException('Replace declined', 'AbortError');
    }
    const handle = isPackage
        ? await folder.getDirectoryHandle(fileName, { create: true })
        : await folder.getFileHandle(fileName, { create: true });
    const doc = await upsertDiskDocument({
        name: fileName,
        format,
        handle,
        parent: folder
    });
    return { doc, exists };
}

async function entryExists(
    folder: FileSystemDirectoryHandle,
    name: string,
    isDirectory: boolean
): Promise<boolean> {
    try {
        if (isDirectory) await folder.getDirectoryHandle(name);
        else await folder.getFileHandle(name);
        return true;
    } catch {
        return false;
    }
}

function diskPlugin(): DiskPlugin | null {
    return plugin<DiskPlugin>('disk');
}

function ensureNotOpenElsewhere(key: string, name: string): void {
    const own = window.counterpunchWindows?.documentKey;
    if (key !== own && documentOpenState(key)) {
        throw new Error(
            `${name} is open in another window. Close it there first, or save under a different name.`
        );
    }
}

async function saveToDisk(
    fileName: string,
    format: FontFormatKey,
    glyphsVersion: GlyphsFormatVersion | undefined
): Promise<void> {
    const disk = diskPlugin();
    if (!disk) throw new Error('Saving to this computer is not available.');
    // Choosing a file empties it, so stop before that if possible.
    requireNoKnownMissingEdits();
    const { doc, exists } = await chooseDiskLocation(fileName, format);
    try {
        await writeToDisk(disk, doc, exists, glyphsVersion);
    } catch (error) {
        const note =
            fontFormatKind(format) === 'file' && !isAbortError(error)
                ? await emptiedFileNote(doc.handle as FileSystemFileHandle)
                : '';
        if (!note) throw error;
        if (error instanceof MissingEditsError) throw error.withNote(note);
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message} ${note}`);
    }
}

async function writeToDisk(
    disk: DiskPlugin,
    doc: DiskDocument,
    exists: boolean,
    glyphsVersion: GlyphsFormatVersion | undefined
): Promise<void> {
    ensureNotOpenElsewhere(diskDocumentKey(doc), doc.name);
    // A save still running writes through the old document's folder.
    await window.fontManager?.currentFont?.savesSettled();
    const previous = disk.document;
    disk.attachDocument(doc);
    try {
        await saveCurrentFontAs(disk, `/${doc.name}`, {
            exists,
            glyphsVersion
        });
    } catch (error) {
        if (previous) disk.attachDocument(previous);
        else disk.detachDocument();
        throw error;
    }
}

async function saveToBrowser(
    fileName: string,
    glyphsVersion: GlyphsFormatVersion | undefined
): Promise<void> {
    const memory = plugin<FilesystemPlugin>('memory');
    if (!memory) throw new Error('Browser storage is not available.');
    const path = `/${fileName}`;
    const key = `memory://${fileName}`;
    ensureNotOpenElsewhere(key, fileName);
    const exists = await memory.getAdapter().fileExists(path);
    if (
        exists &&
        !confirm(`“${fileName}” already exists in browser storage. Replace it?`)
    ) {
        throw new DOMException('Replace declined', 'AbortError');
    }
    await saveCurrentFontAs(memory, path, { exists, glyphsVersion });
}

async function saveToCloud(name: string): Promise<boolean> {
    const cloud = plugin<CloudPluginLike>('cloud');
    if (!cloud) throw new Error('The cloud is not available.');
    await flushPendingEdits();
    const saved = await withLoadingCursor(() => cloud.handleSaveAs(name));
    if (saved) syncEditorFileStateFromCurrentFont();
    return saved;
}

/**
 * Save into a folder of a repository. Prompts for GitHub sign-in if needed,
 * then lets the plugin choose the target branch, PR, or fork.
 */
async function saveToGitHub(
    fileName: string,
    glyphsVersion: GlyphsFormatVersion | undefined,
    spec: GitHubRepositorySpec,
    folder: string
): Promise<void> {
    const github = plugin<GitHubPlugin>('github');
    if (!github) throw new Error('GitHub is not available.');
    await github.ensureCredential('Sign in to GitHub to save this font.');
    const inside = folder.replace(/^\/+|\/+$/g, '');
    const path = `/${spec.owner}/${spec.repo}/${inside ? `${inside}/` : ''}${fileName}`;
    ensureNotOpenElsewhere(`github://${path.replace(/^\/+/, '')}`, fileName);
    const exists = await github.getAdapter().fileExists(path);
    if (
        exists &&
        !confirm(
            `“${fileName}” already exists in ${repositoryLabel(spec)}. Replace it?`
        )
    ) {
        throw new DOMException('Replace declined', 'AbortError');
    }
    github.clearSessionSavePlan(spec, null);
    await saveCurrentFontAs(github, path, { exists, glyphsVersion });
}

// --- The dialog ---------------------------------------------------------

let open: Promise<SaveOutcome> | null = null;

/**
 * Show the Save As dialog for the current font. Resolves when the dialog is
 * closed and any save it started has ended, with how that went.
 */
export function showSaveAsDialog(
    options: { destination?: SaveDestination } = {}
): Promise<SaveOutcome> {
    if (open) return open;
    const font = window.fontManager?.currentFont;
    if (!font) return Promise.resolve('failed');
    if (isPartiallyLoadedFont()) {
        showNotice(PARTIAL_FONT_SAVE_AS_MESSAGE);
        return Promise.resolve('failed');
    }
    open = new Promise((resolve) => openSaveAsDialog(font, options, resolve));
    return open;
}

function openSaveAsDialog(
    font: OpenedFont,
    options: { destination?: SaveDestination },
    onEnd: (outcome: SaveOutcome) => void
): void {
    let outcome: SaveOutcome = 'cancelled';
    const end = () => {
        open = null;
        onEnd(outcome);
    };

    const cloudPromise = cloudState();
    const githubPromise = githubState();
    const initial = defaultNameAndFormat();
    const initialGlyphsVersion = defaultGlyphsVersion();
    let cloud: CloudState = { available: false, note: 'Checking…' };
    let github: GitHubState = {
        available: false,
        note: 'Checking…',
        repositories: []
    };
    let dest: SaveDestination =
        options.destination ?? defaultDestination(cloud, github);
    let userChoseDestination = false;
    let isSaving = false;
    let isClosed = false;
    const fileAccess = supportsFileAccess;

    const dialog = openDialog({
        title: `Save ${font.name || 'font'} as`,
        className: 'font-window-save-as',
        onClose: () => {
            isClosed = true;
            if (!isSaving) end();
        }
    });
    dialog.body.innerHTML = `
        <div class="font-window-fields">
            <label>Name<span class="font-window-control font-window-name">${icon('edit')}<input type="text" data-name spellcheck="false" value="${escapeHtml(initial.name)}"><span class="font-window-ext" data-ext aria-hidden="true"></span></span></label>
            <div class="font-window-field-row">
                <label data-format-field>Format<span class="font-window-control">${icon('description')}<select data-format>${WRITABLE_FORMATS.map(
                    (key) =>
                        `<option value="${key}"${key === initial.format ? ' selected' : ''}>${escapeHtml(FONT_FORMATS[key].label)}</option>`
                ).join('')}</select></span></label>
                <label data-glyphs-version-field>Glyphs version<span class="font-window-control">${icon('history')}<select data-glyphs-version>${(
                    [3, 4] as const
                )
                    .map(
                        (version) =>
                            `<option value="${version}"${version === initialGlyphsVersion ? ' selected' : ''}>Glyphs ${version}</option>`
                    )
                    .join('')}</select></span></label>
            </div>
        </div>
        <div class="font-window-destinations" role="radiogroup" aria-label="Where to save">
            <button type="button" class="font-window-destination" role="radio" data-dest="disk"${fileAccess ? '' : ' disabled'}>${icon('computer')}<span><b>This computer</b><small data-hint="disk"></small></span><span class="font-window-radio"></span></button>
            <button type="button" class="font-window-destination" role="radio" data-dest="cloud" disabled>${icon('cloud')}<span><b>Cloud</b><small data-hint="cloud">${escapeHtml(cloud.note)}</small></span><span class="font-window-radio"></span></button>
            <button type="button" class="font-window-destination" role="radio" data-dest="github" disabled>${icon('code')}<span><b>GitHub</b><small data-hint="github">${escapeHtml(github.note)}</small></span><span class="font-window-radio"></span></button>
            <button type="button" class="font-window-destination" role="radio" data-dest="browser">${icon('web')}<span><b>Browser storage</b><small>Stays in this browser only</small></span><span class="font-window-radio"></span></button>
        </div>
        <div data-github-fields hidden>
            <div class="font-window-fields"><div class="font-window-field-row">
                <label>Repository<span class="font-window-control">${icon('code')}<input type="text" data-github-repository list="font-window-github-repos" placeholder="owner/repository" spellcheck="false" autocomplete="off"></span></label>
                <label>Folder<span class="font-window-control">${icon('folder')}<input type="text" data-github-folder list="font-window-github-folders" placeholder="Top of the repository" spellcheck="false" autocomplete="off"></span></label>
            </div></div>
            <datalist id="font-window-github-repos"></datalist>
            <datalist id="font-window-github-folders"></datalist>
        </div>
        <div class="font-window-dialog-actions">
            <button type="button" class="dialog-button" data-close>Cancel</button>
            <button type="button" class="dialog-button dialog-button-primary" data-go></button>
        </div>`;

    const body = dialog.body;
    const nameInput = body.querySelector('[data-name]') as HTMLInputElement;
    const formatSelect = body.querySelector(
        '[data-format]'
    ) as HTMLSelectElement;
    const glyphsVersionSelect = body.querySelector(
        '[data-glyphs-version]'
    ) as HTMLSelectElement;
    const go = body.querySelector('[data-go]') as HTMLButtonElement;
    const cloudButton = body.querySelector(
        '[data-dest="cloud"]'
    ) as HTMLButtonElement;
    const githubButton = body.querySelector(
        '[data-dest="github"]'
    ) as HTMLButtonElement;
    const githubFields = body.querySelector(
        '[data-github-fields]'
    ) as HTMLElement;
    const githubRepositoryInput = body.querySelector(
        '[data-github-repository]'
    ) as HTMLInputElement;
    const githubRepoList = body.querySelector(
        '#font-window-github-repos'
    ) as HTMLDataListElement;
    const githubFolderInput = body.querySelector(
        '[data-github-folder]'
    ) as HTMLInputElement;
    const githubFolderList = body.querySelector(
        '#font-window-github-folders'
    ) as HTMLDataListElement;
    const githubRepositorySpec = (): GitHubRepositorySpec | null =>
        parseRepositorySpec(githubRepositoryInput.value);

    /** Offer the repository's folders; keep a folder already typed. */
    const loadGitHubFolders = async () => {
        const spec = githubRepositorySpec();
        const github = plugin<GitHubPlugin>('github');
        githubFolderList.innerHTML = '';
        if (!spec || !github) return;
        try {
            const folders = await github.foldersOf(spec);
            const current = githubRepositorySpec();
            if (
                !current ||
                repositoryLabel(current).toLowerCase() !==
                    repositoryLabel(spec).toLowerCase()
            ) {
                return;
            }
            githubFolderList.innerHTML = folders
                .filter(Boolean)
                .map((folder) => `<option value="${escapeHtml(folder)}">`)
                .join('');
        } catch (error) {
            console.warn('Could not list the repository’s folders', error);
        }
    };
    githubRepositoryInput.addEventListener('change', () => {
        githubFolderInput.value = '';
        void loadGitHubFolders();
    });

    /** Fill the repository suggestions, starting where the font lives. */
    const fillGitHubFields = () => {
        const place = currentGitHubPlace();
        githubRepoList.innerHTML = github.repositories
            .map(
                (repository) =>
                    `<option value="${escapeHtml(repositoryLabel(repository))}">`
            )
            .join('');
        if (!githubRepositoryInput.value) {
            githubRepositoryInput.value =
                place?.label ??
                (github.repositories[0]
                    ? repositoryLabel(github.repositories[0])
                    : '');
        }
        if (place && !githubFolderInput.value) {
            githubFolderInput.value = place.folder;
        }
        void loadGitHubFolders();
    };

    const baseName = () => nameInput.value.trim() || 'Untitled';
    const format = () => formatSelect.value as FontFormatKey;
    const glyphsVersion = (): GlyphsFormatVersion | undefined =>
        dest !== 'cloud' && isGlyphsFormat(format())
            ? (Number(glyphsVersionSelect.value) as GlyphsFormatVersion)
            : undefined;

    const update = () => {
        const kind = fontFormatKind(format());
        const fileName = baseName() + FONT_FORMATS[format()].ext;
        body.querySelectorAll<HTMLElement>('[data-dest]').forEach((el) => {
            const on = el.dataset.dest === dest;
            el.classList.toggle('is-selected', on);
            el.setAttribute('aria-checked', String(on));
        });
        (body.querySelector('[data-hint="disk"]') as HTMLElement).textContent =
            !fileAccess
                ? 'This browser can’t save to your computer'
                : kind === 'file'
                  ? 'Choose where to save in the next window'
                  : kind === 'package'
                    ? `Pick a folder; ${fileName} is created inside it`
                    : `Pick a folder; ${fileName} and its UFOs are created inside it`;
        (body.querySelector('[data-hint="cloud"]') as HTMLElement).textContent =
            cloud.note;
        (
            body.querySelector('[data-hint="github"]') as HTMLElement
        ).textContent = github.note;
        // The cloud saves by name alone, without an extension.
        (body.querySelector('[data-ext]') as HTMLElement).textContent =
            dest === 'cloud' ? '' : FONT_FORMATS[format()].ext;
        cloudButton.disabled = !cloud.available;
        cloudButton.title = cloud.blocked ?? '';
        githubButton.disabled = !github.available;
        githubFields.hidden = dest !== 'github' || !github.available;
        (body.querySelector('[data-format-field]') as HTMLElement).hidden =
            dest === 'cloud';
        (
            body.querySelector('[data-glyphs-version-field]') as HTMLElement
        ).hidden = dest === 'cloud' || !isGlyphsFormat(format());
        go.textContent =
            dest === 'disk'
                ? kind === 'file'
                    ? 'Choose location…'
                    : 'Choose folder…'
                : dest === 'cloud'
                  ? 'Save to cloud'
                  : dest === 'github'
                    ? 'Save to GitHub'
                    : 'Save';
        go.disabled =
            isSaving ||
            (dest === 'cloud' && !cloud.available) ||
            (dest === 'github' && !github.available) ||
            (dest === 'disk' && !fileAccess);
    };

    body.querySelectorAll<HTMLButtonElement>('[data-dest]').forEach((el) =>
        el.addEventListener('click', () => {
            userChoseDestination = true;
            dest = el.dataset.dest as SaveDestination;
            update();
        })
    );
    formatSelect.addEventListener('change', update);
    glyphsVersionSelect.addEventListener('change', update);
    nameInput.addEventListener('input', (event) => {
        // A pasted or dropped file name chooses its format and loses its
        // extension, which the field shows after the name.
        const { inputType } = event as InputEvent;
        if (inputType === 'insertFromPaste' || inputType === 'insertFromDrop') {
            const pasted = splitFontFileName(nameInput.value);
            if (pasted) {
                nameInput.value = pasted.name;
                formatSelect.value = pasted.format;
            }
        }
        update();
    });
    nameInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') go.click();
    });
    update();
    nameInput.select();

    void Promise.allSettled([cloudPromise, githubPromise]).then(
        ([cloudResult, githubResult]) => {
            if (isClosed) return;
            cloud =
                cloudResult.status === 'fulfilled'
                    ? cloudResult.value
                    : {
                          available: false,
                          note: CLOUD_UNREACHABLE_NOTE
                      };
            github =
                githubResult.status === 'fulfilled'
                    ? githubResult.value
                    : {
                          available: false,
                          note: 'GitHub isn’t available right now',
                          repositories: []
                      };
            if (!options.destination && !userChoseDestination && !isSaving) {
                dest = defaultDestination(cloud, github);
            }
            fillGitHubFields();
            update();
        }
    );

    const saveToGitHubFields = async (
        fileName: string,
        version: GlyphsFormatVersion | undefined
    ) => {
        const spec = githubRepositorySpec();
        if (!spec) {
            throw new Error('Enter a GitHub repository as owner/name.');
        }
        await saveToGitHub(fileName, version, spec, githubFolderInput.value);
    };

    go.addEventListener('click', async () => {
        if (isSaving) return;
        if (baseName().includes('/') || baseName().includes('\\')) {
            reportError(new Error('A name can’t contain / or \\.'));
            return;
        }
        const fileName = baseName() + FONT_FORMATS[format()].ext;
        // The pickers must open in this click's turn: no awaits before them.
        const version = glyphsVersion();
        const saving =
            dest === 'disk'
                ? saveToDisk(fileName, format(), version)
                : dest === 'cloud'
                  ? saveToCloud(baseName())
                  : dest === 'github'
                    ? saveToGitHubFields(fileName, version)
                    : saveToBrowser(fileName, version);
        isSaving = true;
        go.disabled = true;
        try {
            const result = await saving;
            if (result === false) {
                outcome = 'cancelled';
                return;
            }
            outcome = 'saved';
            writeSetting(LAST_DESTINATION_KEY, dest);
            if (dest !== 'cloud') writeSetting(LAST_FORMAT_KEY, format());
            if (version) writeSetting(LAST_GLYPHS_VERSION_KEY, String(version));
        } catch (error) {
            // Linked windows may have heard of the new place meanwhile.
            window.windowSync?.announceFontHome();
            outcome = isAbortError(error) ? 'cancelled' : 'failed';
            if (!isAbortError(error)) console.error('Save As failed', error);
            reportError(error);
        } finally {
            isSaving = false;
            if (isClosed) end();
            else if (outcome === 'saved') dialog.close();
            else update();
        }
    });
}

window.saveFontAs = showSaveAsDialog;
