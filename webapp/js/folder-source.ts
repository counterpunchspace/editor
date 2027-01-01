// Folder font sources (.ufo, .glyphspackage, and a .designspace with its
// UFOs): which files make up the source, what is on disk, and what changed
// since the last save, so that saving and external changes touch single
// files instead of the whole folder.

import {
    deriveGlyphNameFromPath,
    getPathSegments,
    type ChangeLogEntry
} from './change-log';
import type { FileSystemAdapter } from './file-system-adapter';
import {
    CORE_CODEPOINT_INDEX_KEY,
    CORE_GLYPH_CATALOG_KEY
} from './filesystem-plugins/cloud-glyph-catalog';
import { resolveRelativePath } from './relative-path';
import { callSourceWasmOp } from './source-wasm-ops';

export type FolderSourceFormat = 'ufo' | 'glyphspackage' | 'designspace';

/**
 * Which files belong to a folder source. A designspace project is the
 * document and the UFOs it names, in the document's folder, among whatever
 * else that folder holds.
 */
export type FolderSourceLayout = {
    format: FolderSourceFormat;
    /** Designspace: the document's file name. */
    document?: string;
    /** Designspace: its UFOs, by path relative to the document's folder. */
    ufoDirs?: string[];
};

type LayoutLike = FolderSourceFormat | FolderSourceLayout;

function asLayout(layout: LayoutLike): FolderSourceLayout {
    return typeof layout === 'string' ? { format: layout } : layout;
}

const FOLDER_READ_CONCURRENCY = 16;

/** The folder source format of `path`, or null for a single-file source. */
export function folderSourceFormatForPath(
    path: string
): FolderSourceFormat | null {
    const extension = path.split('.').pop()?.toLowerCase() || '';
    if (extension === 'ufo') {
        return 'ufo';
    }
    if (extension === 'glyphspackage' || extension === 'glyphpackage') {
        return 'glyphspackage';
    }
    if (extension === 'designspace') {
        return 'designspace';
    }
    return null;
}

/**
 * The folder a source's file paths are relative to: the source itself, or
 * a designspace document's folder.
 */
export function folderSourceRoot(
    path: string,
    format: FolderSourceFormat
): string {
    if (format !== 'designspace') {
        return path.replace(/\/+$/, '');
    }
    const index = path.lastIndexOf('/');
    return index > 0 ? path.slice(0, index) : '';
}

const UFO_TOP_LEVEL_FILES = new Set([
    'metainfo.plist',
    'fontinfo.plist',
    'groups.plist',
    'kerning.plist',
    'lib.plist',
    'features.fea',
    'layercontents.plist'
]);
const PACKAGE_TOP_LEVEL_FILES = new Set([
    'fontinfo.plist',
    'order.plist',
    'UIState.plist'
]);
// Glyphs 4 packages keep these in their own files.
const PACKAGE_GLYPHS4_FILES = new Set(['kerning.plist', 'note.md']);

/** A layer directory file of a UFO: `glyphs[.name]/<file>`. */
function isUfoLayerFile(relativePath: string): boolean {
    return /^glyphs(\.[^/]+)?\/[^/]+$/.test(relativePath);
}

function isTransientFile(relativePath: string): boolean {
    const baseName = relativePath.split('/').pop() || '';
    // Hidden files and the swap files Chrome writes next to a file in progress.
    return baseName.startsWith('.') || baseName.endsWith('.crswap');
}

/**
 * Where a path of a designspace project lives: the document, a file inside
 * one of its UFOs (with the path inside that UFO), or neither.
 */
function designspacePart(
    layout: FolderSourceLayout,
    relativePath: string
): { document: true } | { ufo: string; inner: string } | null {
    if (relativePath === layout.document) {
        return { document: true };
    }
    for (const ufo of layout.ufoDirs || []) {
        if (relativePath.startsWith(`${ufo}/`)) {
            return { ufo, inner: relativePath.slice(ufo.length + 1) };
        }
    }
    return null;
}

/** Applies a UFO rule to a designspace project's UFO files. */
function forUfoFiles(
    layout: FolderSourceLayout,
    relativePath: string,
    ufoRule: (inner: string) => boolean,
    documentRule: boolean
): boolean {
    if (layout.format !== 'designspace') {
        return ufoRule(relativePath);
    }
    const part = designspacePart(layout, relativePath);
    if (!part) {
        return false;
    }
    return 'document' in part ? documentRule : ufoRule(part.inner);
}

/**
 * Whether opening the source reads this file. A UFO's `data/` and `images/`
 * are never read: saving leaves them alone, so they need not be loaded.
 */
export function isFolderSourceFile(
    layoutLike: LayoutLike,
    relativePath: string
): boolean {
    const layout = asLayout(layoutLike);
    if (isTransientFile(relativePath)) {
        return false;
    }
    if (layout.format === 'glyphspackage') {
        return (
            PACKAGE_TOP_LEVEL_FILES.has(relativePath) ||
            PACKAGE_GLYPHS4_FILES.has(relativePath) ||
            /^glyphs\/[^/]+\.glyph$/.test(relativePath) ||
            /^features\/[^/]+\.fea$/.test(relativePath)
        );
    }
    return forUfoFiles(
        layout,
        relativePath,
        (inner) => !/^(data|images)\//.test(inner),
        true
    );
}

/** Whether a directory can hold files opening the source reads. */
function isFolderSourceDirectory(
    format: FolderSourceFormat,
    relativePath: string
): boolean {
    if (isTransientFile(relativePath)) {
        return false;
    }
    if (format === 'glyphspackage') {
        return relativePath === 'glyphs' || relativePath === 'features';
    }
    return relativePath !== 'data' && relativePath !== 'images';
}

/**
 * Whether saving owns this file: a full save that no longer writes it
 * deletes it. Feature files a UFO includes are written but never deleted,
 * nor is anything else Counterpunch does not model.
 */
export function isManagedFolderSourceFile(
    layoutLike: LayoutLike,
    relativePath: string
): boolean {
    const layout = asLayout(layoutLike);
    if (layout.format === 'glyphspackage') {
        return isFolderSourceFile(layout, relativePath);
    }
    return forUfoFiles(
        layout,
        relativePath,
        (inner) =>
            UFO_TOP_LEVEL_FILES.has(inner) ||
            // Not layerinfo.plist: fonts opened by earlier versions don't have
            // the layer colors and libs in it, so a save must not delete it.
            (isUfoLayerFile(inner) &&
                (inner.endsWith('.glif') ||
                    inner.endsWith('/contents.plist')) &&
                !isTransientFile(inner)),
        true
    );
}

/** Whether a change to this file is a change to one glyph alone. */
export function isGlyphFile(
    layoutLike: LayoutLike,
    relativePath: string
): boolean {
    const layout = asLayout(layoutLike);
    if (layout.format === 'glyphspackage') {
        return /^glyphs\/[^/]+\.glyph$/.test(relativePath);
    }
    return forUfoFiles(
        layout,
        relativePath,
        (inner) => isUfoLayerFile(inner) && inner.endsWith('.glif'),
        false
    );
}

/**
 * Files whose text the WASM side needs: a UFO's `metainfo.plist`,
 * `layercontents.plist` and `contents.plist` to keep its version and names, and
 * its `features.fea` to know which files that includes, a package's `fontinfo.plist` and a designspace document to load single glyphs.
 */
function isLayoutFile(layout: FolderSourceLayout, relativePath: string) {
    if (layout.format === 'glyphspackage') {
        return relativePath === 'fontinfo.plist';
    }
    return forUfoFiles(
        layout,
        relativePath,
        (inner) =>
            inner === 'metainfo.plist' ||
            inner === 'features.fea' ||
            inner === 'layercontents.plist' ||
            (isUfoLayerFile(inner) && inner.endsWith('/contents.plist')),
        true
    );
}

/** In this order, one after the other, see `folderWritePhase`. */
export const FOLDER_WRITE_PHASES = [0, 1, 2, 3] as const;

/**
 * When a save writes a file, compared with the others: a UFO 2 that becomes a
 * UFO 3 opens with its kerning whenever that is interrupted, and is known by
 * its first file until the last one is there. babelfont's `write_order`
 * (`convertors/folder_source.rs`) has the same order.
 */
export function folderWritePhase(
    relativePath: string
): (typeof FOLDER_WRITE_PHASES)[number] {
    switch (relativePath.split('/').pop()) {
        case 'layercontents.plist':
            return 0;
        case 'groups.plist':
            return 1;
        case 'metainfo.plist':
            return 3;
        default:
            return 2;
    }
}

/**
 * A 53-bit content hash (cyrb53) combined with the length. A collision would
 * hide one change from one save or reload; at these odds that is acceptable
 * for keeping every file's text out of memory.
 */
export function hashBytes(bytes: Uint8Array): string {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < bytes.length; i++) {
        const byte = bytes[i];
        h1 = Math.imul(h1 ^ byte, 2654435761);
        h2 = Math.imul(h2 ^ byte, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    const hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
    return `${bytes.length}:${hash.toString(36)}`;
}

function toBytes(content: string | Uint8Array): Uint8Array {
    return typeof content === 'string'
        ? new TextEncoder().encode(content)
        : content;
}

/** Joins a folder source root and a path relative to it. */
export function joinSourcePath(root: string, relativePath: string): string {
    return `${root.replace(/\/+$/, '')}/${relativePath}`;
}

type RateLimitCheckingAdapter = FileSystemAdapter & {
    checkRateLimitForFiles?: (paths: string[]) => Promise<void>;
};

const baseNameOf = (path: string) => path.replace(/\/+$/, '').split('/').pop();

async function collectFolderSourceFilePaths(
    adapter: FileSystemAdapter,
    rootPath: string,
    format: Exclude<FolderSourceFormat, 'designspace'>
): Promise<string[]> {
    const root = rootPath.replace(/\/+$/, '');
    const files: string[] = [];
    const walk = async (
        directory: string,
        relPrefix: string
    ): Promise<void> => {
        const items = await adapter.scanDirectory(directory);
        const subdirectories: Array<{ path: string; relPrefix: string }> = [];
        for (const [name, item] of Object.entries(items)) {
            const baseName = baseNameOf(item.path) || name;
            const relativePath = relPrefix
                ? `${relPrefix}/${baseName}`
                : baseName;
            if (item.is_dir) {
                if (isFolderSourceDirectory(format, relativePath)) {
                    subdirectories.push({
                        path: item.path,
                        relPrefix: relativePath
                    });
                }
            } else if (isFolderSourceFile(format, relativePath)) {
                files.push(relativePath);
            }
        }
        await Promise.all(
            subdirectories.map((sub) => walk(sub.path, sub.relPrefix))
        );
    };
    await walk(root, '');
    return files;
}

async function readFolderSourceFiles(
    adapter: FileSystemAdapter,
    rootPath: string,
    files: string[]
): Promise<Record<string, Uint8Array>> {
    const root = rootPath.replace(/\/+$/, '');
    const entries: Record<string, Uint8Array> = {};
    let next = 0;
    const readNext = async (): Promise<void> => {
        while (next < files.length) {
            const relativePath = files[next++];
            entries[relativePath] = toBytes(
                await adapter.readFile(joinSourcePath(root, relativePath))
            );
        }
    };
    await Promise.all(
        Array.from({ length: FOLDER_READ_CONCURRENCY }, () => readNext())
    );
    return entries;
}

/**
 * Reads the files opening a UFO or package needs, by path relative to
 * `rootPath`, several at a time.
 */
export async function collectFolderSourceEntries(
    adapter: FileSystemAdapter,
    rootPath: string,
    format: Exclude<FolderSourceFormat, 'designspace'>
): Promise<Record<string, Uint8Array>> {
    const root = rootPath.replace(/\/+$/, '');
    const files = await collectFolderSourceFilePaths(adapter, root, format);
    const check = (adapter as RateLimitCheckingAdapter).checkRateLimitForFiles;
    if (typeof check === 'function') {
        await check.call(
            adapter,
            files.map((relativePath) => joinSourcePath(root, relativePath))
        );
    }
    return readFolderSourceFiles(adapter, root, files);
}

/** The UFOs a designspace document names, relative to its folder. */
export async function designspaceUfoDirs(document: string): Promise<string[]> {
    const json = await callSourceWasmOp('designspace_source_files', [document]);
    return JSON.parse(json) as string[];
}

/**
 * Reads a folder source the way opening it needs: for a designspace, the
 * document and its UFOs, by path relative to the document's folder. Returns
 * the files and what they hold on disk. The files also have those outside of
 * the source that a UFO's features include, but the state doesn't: a save
 * never touches them.
 */
export async function readFolderSource(
    adapter: FileSystemAdapter,
    path: string,
    format: FolderSourceFormat
): Promise<{ entries: Record<string, Uint8Array>; state: FolderSourceState }> {
    if (format !== 'designspace') {
        const entries = await collectFolderSourceEntries(adapter, path, format);
        const state = new FolderSourceState(format, entries);
        await rememberUnread(state, entries, adapter, path);
        return { entries, state };
    }
    const root = folderSourceRoot(path, format);
    const document = path.slice(root.length).replace(/^\/+/, '');
    const documentBytes = toBytes(await adapter.readFile(path));
    const ufoDirs = await designspaceUfoDirs(
        new TextDecoder().decode(documentBytes)
    );
    // Walk all UFOs first so rate-limit-aware adapters can pre-check the
    // combined file count across the entire designspace before fetching files.
    const ufoFileLists = await Promise.all(
        ufoDirs.map(async (ufo) => ({
            ufo,
            ufoRoot: joinSourcePath(root, ufo),
            files: await collectFolderSourceFilePaths(
                adapter,
                joinSourcePath(root, ufo),
                'ufo'
            )
        }))
    );
    const check = (adapter as RateLimitCheckingAdapter).checkRateLimitForFiles;
    if (typeof check === 'function') {
        const allPaths = ufoFileLists.flatMap(({ ufoRoot, files }) =>
            files.map((inner) => joinSourcePath(ufoRoot, inner))
        );
        await check.call(adapter, allPaths);
    }
    const entries: Record<string, Uint8Array> = { [document]: documentBytes };
    for (const { ufo, ufoRoot, files } of ufoFileLists) {
        const ufoEntries = await readFolderSourceFiles(adapter, ufoRoot, files);
        for (const [inner, bytes] of Object.entries(ufoEntries)) {
            entries[`${ufo}/${inner}`] = bytes;
        }
    }
    const state = new FolderSourceState({ format, document, ufoDirs }, entries);
    await rememberUnread(state, entries, adapter, root);
    return { entries, state };
}

/** What opening a folder source leaves out. */
export type UnreadSourceFiles = {
    /**
     * Files of glyphs the font doesn't get, because its glyph list doesn't
     * name them. Saving leaves them as they are.
     */
    files: string[];
    /** Glyphs a package's glyph list names that have no file. */
    missing: string[];
    /**
     * Files a UFO's features include and that can't be read, as the features
     * name them. Their `include` statements stay in the feature code.
     */
    includes?: string[];
    /** Files that aren't in the source and that its features may include. */
    include_places?: string[];
};

/** What a save tells the user about UFOs whose features it left alone. */
export function describeOwnFeatures(ufos: string[]): string {
    const names = ufos.slice(0, 5).join(', ');
    const all =
        ufos.length > 5 ? `${names} and ${ufos.length - 5} more` : names;
    return ufos.length === 1
        ? `One UFO had other features than the ones you edited and keeps them: ${all}.`
        : `${ufos.length} UFOs had other features than the ones you edited and keep them: ${all}.`;
}

/** The file a UFO's features include, if the user gave access to it. */
async function readIncludedFile(
    adapter: FileSystemAdapter,
    root: string,
    relativePath: string
): Promise<Uint8Array | null> {
    if (adapter.readNearby) {
        const content = await adapter.readNearby(root, relativePath);
        return content === null ? null : toBytes(content);
    }
    const path = resolveRelativePath(root, relativePath);
    if (!path) return null;
    try {
        return toBytes(await adapter.readFile(`/${path}`));
    } catch {
        return null;
    }
}

/** Also adds the files to `entries` that a UFO's features include. */
async function rememberUnread(
    state: FolderSourceState,
    entries: Record<string, Uint8Array>,
    adapter: FileSystemAdapter,
    root: string
): Promise<void> {
    try {
        state.unread = await findUnread(state, entries);
        // An included file can include others.
        const tried = new Set<string>();
        for (;;) {
            const places = (state.unread.include_places ?? []).filter(
                (place) => !tried.has(place)
            );
            let isAnyFound = false;
            for (const place of places) {
                tried.add(place);
                const bytes = await readIncludedFile(adapter, root, place);
                if (!bytes) continue;
                entries[place] = bytes;
                isAnyFound = true;
            }
            if (!isAnyFound) break;
            state.unread = await findUnread(state, entries);
        }
    } catch (error) {
        // A damaged glyph list: opening the font fails on it and says so, but
        // saving another font over it must still work.
        console.warn('Could not compare the glyph list with the files:', error);
    }
}

async function findUnread(
    state: FolderSourceState,
    entries: Record<string, Uint8Array>
): Promise<UnreadSourceFiles> {
    const decoder = new TextDecoder();
    const texts = state.layoutEntries();
    if (entries['order.plist'])
        texts['order.plist'] = decoder.decode(entries['order.plist']);
    if (state.format !== 'glyphspackage')
        // Any of these can be a file that the features include.
        for (const [file, bytes] of Object.entries(entries))
            if (!/\.(glif|plist|designspace)$/.test(file))
                texts[file] ??= decoder.decode(bytes);
    const find = async () =>
        JSON.parse(
            await callSourceWasmOp('unread_source_files', [
                JSON.stringify({
                    format: state.format,
                    ufoDirs: state.layout.ufoDirs,
                    paths: Object.keys(entries),
                    texts
                })
            ])
        ) as UnreadSourceFiles;
    const unread = await find();
    if (
        state.format !== 'glyphspackage' ||
        unread.files.length === 0 ||
        unread.missing.length === 0
    )
        return unread;
    // One of these can be a missing glyph's file by another name.
    for (const file of unread.files)
        texts[file] = decoder.decode(entries[file]);
    return find();
}

/** What to tell the user about `unread` when the font opens, if anything. */
export function describeUnread(unread: UnreadSourceFiles): string | null {
    const list = (names: string[]) => {
        const shown = names.slice(0, 3).join(', ');
        const more = names.length - 3;
        return more > 0 ? `${shown} and ${more} more` : shown;
    };
    const glyphFiles = unread.files.filter(
        (file) => !file.endsWith('/contents.plist')
    );
    const messages: string[] = [];
    if (glyphFiles.length > 0)
        messages.push(
            `The font’s glyph list doesn’t name ${glyphFiles.length === 1 ? 'the glyph in this file, so it isn’t' : `the glyphs in ${glyphFiles.length} files, so they aren’t`} shown: ${list(glyphFiles)}. Saving leaves ${glyphFiles.length === 1 ? 'the file' : 'the files'} unchanged.`
        );
    if (unread.missing.length > 0)
        messages.push(
            `${unread.missing.length === 1 ? 'A glyph in the font’s glyph list has no file and isn’t' : `${unread.missing.length} glyphs in the font’s glyph list have no file and aren’t`} shown: ${list(unread.missing)}.`
        );
    const includes = unread.includes ?? [];
    if (includes.length > 0)
        messages.push(
            includes.length === 1
                ? `The font’s features include a file that Counterpunch can’t read: ${list(includes)}. The include statement stays in the feature code. To use the file, open the folder that has both it and the font.`
                : `The font’s features include ${includes.length} files that Counterpunch can’t read: ${list(includes)}. The include statements stay in the feature code. To use the files, open the folder that has both them and the font.`
        );
    return messages.length > 0 ? messages.join(' ') : null;
}

/**
 * What a folder source holds on disk, as Counterpunch last read or wrote it:
 * a hash per file, plus the text of the few files the serializer needs.
 */
/** A `FolderSourceState` as data, to send or store. */
export type FolderSourceRecord = {
    layout: FolderSourceLayout;
    isOrigin: boolean;
    unread: UnreadSourceFiles;
    hashes: Record<string, string>;
    layoutTexts: Record<string, string>;
};

export class FolderSourceState {
    readonly format: FolderSourceFormat;
    readonly layout: FolderSourceLayout;
    /**
     * Whether the font was read from here. A UFO's features can include files
     * next to it, which another place doesn't have.
     */
    isOrigin = true;
    /**
     * Whether another app may have added glyphs that the font didn’t get, so
     * that a glyph only the files have isn’t taken for one the user deleted.
     * After a reload from disk, too: undoing that takes back what the font
     * knows of such glyphs.
     */
    isChangedElsewhere = false;
    /** What opening the source left out. */
    unread: UnreadSourceFiles = { files: [], missing: [] };
    private hashes = new Map<string, string>();
    private layoutTexts = new Map<string, string>();

    constructor(layout: LayoutLike, entries: Record<string, Uint8Array>) {
        this.layout = { ...asLayout(layout) };
        this.format = this.layout.format;
        for (const [relativePath, bytes] of Object.entries(entries)) {
            this.record(relativePath, bytes);
        }
    }

    static fromRecord(record: FolderSourceRecord): FolderSourceState {
        const state = new FolderSourceState(record.layout, {});
        state.isOrigin = record.isOrigin;
        // The font can have been reloaded since, and another window can undo
        // that.
        state.isChangedElsewhere = true;
        state.unread = record.unread;
        state.hashes = new Map(Object.entries(record.hashes));
        state.layoutTexts = new Map(Object.entries(record.layoutTexts));
        return state;
    }

    toRecord(): FolderSourceRecord {
        return {
            layout: this.layout,
            isOrigin: this.isOrigin,
            unread: this.unread,
            hashes: Object.fromEntries(this.hashes),
            layoutTexts: Object.fromEntries(this.layoutTexts)
        };
    }

    /** Nobody knows what the files held: each one counts as changed. */
    forgetContents(): void {
        this.isChangedElsewhere = true;
        for (const path of this.hashes.keys()) this.hashes.set(path, '');
    }

    /** A designspace project's UFOs changed, e.g. after saving a new one. */
    setUfoDirs(ufoDirs: string[]): void {
        this.layout.ufoDirs = ufoDirs;
    }

    /** Whether `content` is what the file held when last read or written. */
    isUnchanged(relativePath: string, content: string | Uint8Array): boolean {
        return this.hashes.get(relativePath) === hashBytes(toBytes(content));
    }

    has(relativePath: string): boolean {
        return this.hashes.has(relativePath);
    }

    /** Remember that the file now holds `content`. */
    record(relativePath: string, content: string | Uint8Array): void {
        const bytes = toBytes(content);
        this.hashes.set(relativePath, hashBytes(bytes));
        // Written by a save, it is a glyph of the font from now on.
        this.unread.files = this.unread.files.filter((f) => f !== relativePath);
        if (isLayoutFile(this.layout, relativePath)) {
            this.layoutTexts.set(
                relativePath,
                typeof content === 'string'
                    ? content
                    : new TextDecoder().decode(bytes)
            );
        }
    }

    /** Remember that the file is gone. */
    forget(relativePath: string): void {
        this.hashes.delete(relativePath);
        this.layoutTexts.delete(relativePath);
    }

    /** The files a full save owns, so that one not written again is stale. */
    managedPaths(): string[] {
        const unread = new Set(this.unread.files);
        return [...this.hashes.keys()].filter(
            (relativePath) =>
                !unread.has(relativePath) &&
                isManagedFolderSourceFile(this.layout, relativePath)
        );
    }

    /**
     * Each UFO's layout file texts, see `isLayoutFile` (UFO, designspace), and
     * the `.glif` files that opening left out, without their text: a new glyph
     * must not take the name of one.
     */
    layoutEntries(): Record<string, string> {
        const texts = [...this.layoutTexts].filter(
            ([path]) => path !== this.layout.document
        );
        const unread = this.unread.files.filter((f) => f.endsWith('.glif'));
        return Object.fromEntries([
            ...unread.map((path) => [path, '']),
            ...texts
        ]);
    }

    /**
     * The names of what is in the project's folder `root` without being part
     * of it: a new UFO must not take the place of another font's.
     */
    async foreignNames(
        adapter: FileSystemAdapter,
        root: string
    ): Promise<string[]> {
        const own = new Set(
            [...this.hashes.keys()].map((path) => path.split('/')[0])
        );
        const items = Object.entries(await adapter.scanDirectory(root || '/'));
        return items
            .map(([name, { path }]) => baseNameOf(path) || name)
            .filter((name) => !own.has(name));
    }

    /** The package's `fontinfo.plist` text (.glyphspackage). */
    fontinfoText(): string | undefined {
        return this.layoutTexts.get('fontinfo.plist');
    }

    /** The designspace document's text. */
    documentText(): string | undefined {
        return this.layout.document
            ? this.layoutTexts.get(this.layout.document)
            : undefined;
    }
}

const IGNORED_TOP_LEVEL_KEYS = new Set([
    'glyphRevisions',
    CORE_GLYPH_CATALOG_KEY,
    CORE_CODEPOINT_INDEX_KEY
]);

/** Which files the next save has to rewrite. */
export type FolderSavePlan = {
    /** Glyphs whose files to write; a name the font lost is deleted. */
    glyphs: string[];
    /** Also write the font-level files. */
    fontLevel: boolean;
    /** Rewrite the whole source (writing only files that changed). */
    full: boolean;
};

/**
 * Collects committed changes since the last save into the files they touch.
 * It errs towards bigger saves: anything it cannot place in one glyph's file
 * makes the font-level files or the whole source dirty.
 */
export class FolderSaveTracker {
    private glyphs = new Set<string>();
    private fontLevel = false;
    private kerningGroups = false;
    private full = false;
    /** Tab looks go along with the next save, but are no edit. */
    private tabsNoted = false;

    recordEntries(entries: ChangeLogEntry[]): void {
        for (const entry of entries) {
            if (entry.semanticChangeLogEntries?.length) {
                this.recordEntries(entry.semanticChangeLogEntries);
                continue;
            }
            this.recordEntry(entry);
        }
    }

    private recordEntry(entry: ChangeLogEntry): void {
        if (entry.compileChangeSource === 'editor-tabs-passive') {
            this.tabsNoted = true;
            return;
        }
        for (const rename of entry.glyphRenames || []) {
            this.glyphs.add(rename.oldName);
            this.glyphs.add(rename.newName);
            this.fontLevel = true;
        }
        const segments = getPathSegments(entry.path);
        const topLevel = segments[0];
        if (topLevel === undefined) {
            this.full = true;
            return;
        }
        if (IGNORED_TOP_LEVEL_KEYS.has(String(topLevel))) {
            return;
        }
        if (topLevel === 'glyphs') {
            const glyphName = deriveGlyphNameFromPath(entry.path);
            if (!glyphName) {
                this.full = true;
                return;
            }
            this.glyphs.add(glyphName);
            // Adding or removing a glyph changes the glyph order, and a UFO
            // keeps categories, production names and export flags in lib.plist.
            if (segments[2] !== 'layers') {
                this.fontLevel = true;
            }
            return;
        }
        if (
            topLevel === 'first_kern_groups' ||
            topLevel === 'second_kern_groups'
        ) {
            this.kerningGroups = true;
            this.fontLevel = true;
            return;
        }
        if (topLevel === 'masters') {
            // Station metrics and kerning are font-level; adding or removing a
            // station changes every glyph.
            if (segments.length > 2) {
                this.fontLevel = true;
            } else {
                this.full = true;
            }
            return;
        }
        if (topLevel === 'axes') {
            this.full = true;
            return;
        }
        this.fontLevel = true;
    }

    /** Record these glyphs as different from their files. */
    recordGlyphs(glyphNames: Iterable<string>): void {
        for (const name of glyphNames) this.glyphs.add(name);
    }

    /**
     * Make the next save write the whole source, e.g. into a new folder or
     * because nobody can say what changed.
     */
    requireFullSave(): void {
        this.full = true;
    }

    /** Forget a glyph that now matches its file again. */
    markGlyphClean(glyphName: string): void {
        this.glyphs.delete(glyphName);
    }

    isGlyphDirty(glyphName: string): boolean {
        return this.full || this.glyphs.has(glyphName);
    }

    private get nothingRecorded(): boolean {
        return this.glyphs.size === 0 && !this.fontLevel;
    }

    /** Whether no edit is recorded, nor a full save asked for. */
    get isEmpty(): boolean {
        return this.nothingRecorded && !this.full;
    }

    /** The recorded glyphs that are not among `glyphNames`. */
    glyphsBeside(glyphNames: string[]): string[] {
        return [...this.glyphs].filter((name) => !glyphNames.includes(name));
    }

    /**
     * The save to make. `isUnsaved` covers edits that bypassed the change
     * log: an unsaved font with nothing recorded is saved whole.
     */
    plan(format: FolderSourceFormat, isUnsaved: boolean): FolderSavePlan {
        // A .glyphspackage keeps kerning group membership in the glyph files.
        const full =
            this.full ||
            (this.kerningGroups && format === 'glyphspackage') ||
            (this.nothingRecorded && isUnsaved);
        return {
            glyphs: [...this.glyphs],
            fontLevel: this.fontLevel || this.tabsNoted,
            full
        };
    }

    /**
     * What a save of the recorded changes covers, to describe it. Like
     * `plan`, an unsaved font with nothing recorded counts as everything.
     */
    summary(isUnsaved: boolean): {
        glyphs: string[] | null;
        fontLevel: boolean;
    } {
        if (this.full || (this.nothingRecorded && isUnsaved)) {
            return { glyphs: null, fontLevel: true };
        }
        return {
            glyphs: [...this.glyphs].sort(),
            fontLevel: this.fontLevel || this.tabsNoted
        };
    }

    /** Hand over what is recorded so far and start afresh. */
    take(): FolderSaveTracker {
        const taken = this.copy();
        this.reset();
        return taken;
    }

    copy(): FolderSaveTracker {
        const copy = new FolderSaveTracker();
        copy.restore(this);
        return copy;
    }

    /** Add back what `take` handed over, after a save that failed. */
    restore(taken: FolderSaveTracker): void {
        for (const glyph of taken.glyphs) this.glyphs.add(glyph);
        this.fontLevel ||= taken.fontLevel;
        this.kerningGroups ||= taken.kerningGroups;
        this.full ||= taken.full;
        this.tabsNoted ||= taken.tabsNoted;
    }

    reset(): void {
        this.glyphs.clear();
        this.fontLevel = false;
        this.kerningGroups = false;
        this.full = false;
        this.tabsNoted = false;
    }
}
