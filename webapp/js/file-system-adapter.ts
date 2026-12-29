// File System Adapter
// Abstraction layer for OPFS (memory) and File System Access API (disk)

import { createWorker, OPFSFileSystem } from 'opfs-worker';
import { get, set } from 'idb-keyval';
import { Logger } from './logger';

const console = new Logger('FileSystemAdapter');

export interface FileInfo {
    path: string;
    is_dir: boolean;
    size?: number;
    mtime: string;
    handle?: FileSystemFileHandle | FileSystemDirectoryHandle;
    cloudRole?: 'owner' | 'editor' | 'viewer';
    cloudConnectedPeers?: number;
}

export interface FileSystemAdapter {
    scanDirectory(path: string): Promise<Record<string, FileInfo>>;
    readFile(path: string): Promise<string | Uint8Array>;
    writeFile(path: string, content: string | Uint8Array): Promise<void>;
    createFolder(path: string): Promise<void>;
    deleteItem(path: string, isDir: boolean): Promise<void>;
    renameItem(oldPath: string, newName: string, isDir: boolean): Promise<void>;
    fileExists(path: string): Promise<boolean>;
    checkPermission?(): Promise<PermissionState>;
    requestPermission?(): Promise<PermissionState>;
    /**
     * The file at `relativePath` from `folder`, which `../` may lead out of,
     * or null if there is none that the user gave access to. Only in adapters
     * for which that isn't the same as what is below their root.
     */
    readNearby?(
        folder: string,
        relativePath: string
    ): Promise<string | Uint8Array | null>;
    /**
     * Only in adapters that stage writes until the plugin's `afterSave`
     * commits them: drop what is staged.
     */
    discardPending?(): void;
}

// OPFS Adapter for memory-based file system
export class OPFSAdapter implements FileSystemAdapter {
    private fsPromise: Promise<OPFSFileSystem> | null = null;
    private readonly rootDir: string;

    constructor(rootDir: string = '') {
        this.rootDir = rootDir.replace(/\/+$/, '');
    }

    private getFS(): Promise<OPFSFileSystem> {
        if (!this.fsPromise) {
            const pending = new Promise<OPFSFileSystem>((resolve, reject) => {
                try {
                    resolve(createWorker());
                } catch (error: unknown) {
                    reject(error);
                }
            }).catch((error: unknown) => {
                if (this.fsPromise === pending) {
                    this.fsPromise = null;
                }
                throw error;
            });
            this.fsPromise = pending;
        }
        return this.fsPromise;
    }

    private stripRootPrefix(
        path: string,
        trimTrailingSlashes: boolean
    ): string {
        const clean = trimTrailingSlashes
            ? path.replace(/^\/+|\/+$/g, '')
            : path.replace(/^\/+/, '');
        if (!this.rootDir) return clean;
        const rootName = this.rootDir.replace(/^\/+/, '');
        if (!clean || clean === rootName) return '';
        return clean.startsWith(`${rootName}/`)
            ? clean.slice(rootName.length + 1)
            : clean;
    }

    /**
     * Map a plugin-relative path (e.g. `/Fustat.glyphs`, or legacy
     * `/user/Fustat.glyphs`) to its physical OPFS path under `rootDir`.
     */
    private toPhysicalPath(path: string): string {
        const stripped = this.stripRootPrefix(path, false);
        if (!this.rootDir) return stripped ? `/${stripped}` : '/';
        return stripped ? `${this.rootDir}/${stripped}` : this.rootDir;
    }

    /** Convert a plugin-relative directory path to a normalized logical prefix. */
    private toLogicalPath(path: string): string {
        const stripped = this.stripRootPrefix(path, true);
        return stripped ? `/${stripped}` : '/';
    }

    async scanDirectory(path: string = '/'): Promise<Record<string, FileInfo>> {
        try {
            const fs = await this.getFS();
            const physicalDir = this.toPhysicalPath(path);
            const logicalDir = this.toLogicalPath(path);
            const dirHandle = await fs.readDir(physicalDir);
            const items: Record<string, FileInfo> = {};

            for (const dirEnt of dirHandle || []) {
                const is_dir = dirEnt.kind === 'directory';
                let size = 0;
                let mtime = '';
                const name = dirEnt.name;
                const itemPath =
                    logicalDir === '/' ? `/${name}` : `${logicalDir}/${name}`;

                if (!is_dir) {
                    const fullPath =
                        physicalDir === '/'
                            ? `/${dirEnt.name}`
                            : `${physicalDir}/${dirEnt.name}`;
                    try {
                        const stat = await fs.stat(fullPath);
                        size = stat.size;
                        mtime = stat.mtime;
                    } catch (e) {
                        continue;
                    }
                }

                items[name] = { path: itemPath, is_dir, size, mtime };
            }

            return items;
        } catch (error: any) {
            console.error('[OPFSAdapter]', 'Error scanning directory:', error);
            return {};
        }
    }

    async readFile(path: string): Promise<string | Uint8Array> {
        const fs = await this.getFS();
        // Force binary mode since files are written as Uint8Array
        // This prevents UTF-8 decoding corruption of binary plist files
        return await fs.readFile(this.toPhysicalPath(path), 'binary');
    }

    async writeFile(path: string, content: string | Uint8Array): Promise<void> {
        const fs = await this.getFS();
        // Force binary mode for consistent Uint8Array handling
        await fs.writeFile(this.toPhysicalPath(path), content, 'binary');
    }

    async createFolder(path: string): Promise<void> {
        const fs = await this.getFS();
        await fs.mkdir(this.toPhysicalPath(path), { recursive: true });
    }

    async deleteItem(path: string, isDir: boolean): Promise<void> {
        const fs = await this.getFS();
        await fs.remove(this.toPhysicalPath(path), { recursive: isDir });
    }

    async renameItem(
        oldPath: string,
        newName: string,
        isDir: boolean
    ): Promise<void> {
        const fs = await this.getFS();
        const physicalOld = this.toPhysicalPath(oldPath);
        const parentPath =
            physicalOld.substring(0, physicalOld.lastIndexOf('/')) || '/';
        const newPath =
            parentPath === '/' ? `/${newName}` : `${parentPath}/${newName}`;
        await fs.rename(physicalOld, newPath);
    }

    async fileExists(path: string): Promise<boolean> {
        try {
            const fs = await this.getFS();
            await fs.stat(this.toPhysicalPath(path));
            return true;
        } catch (error) {
            return false;
        }
    }
}

// Native File System Access API Adapter for disk-based file system.
// Each instance persists its directory handle under a dedicated IndexedDB key.
// The Settings Folder uses its own key; the Disk plugin's per-font adapter
// (font-windows/document-root-adapter.ts) is attached to a picked font instead.
export const FONTS_FOLDER_HANDLE_KEY = 'disk-directory-handle';
export const SETTINGS_FOLDER_HANDLE_KEY = 'settings-directory-handle';

export class NativeAdapter implements FileSystemAdapter {
    protected directoryHandle: FileSystemDirectoryHandle | null = null;
    protected rootPath: string = '';
    private readonly storageKey: string;
    private pendingPermissionCheck: Promise<PermissionState> | null = null;
    private permissionQueryTimedOutAt: number | null = null;

    constructor(storageKey: string = FONTS_FOLDER_HANDLE_KEY) {
        this.storageKey = storageKey;
    }

    /** The currently selected directory handle, if any. */
    getDirectoryHandle(): FileSystemDirectoryHandle | null {
        return this.directoryHandle;
    }

    protected resetPermissionCheckState(): void {
        this.pendingPermissionCheck = null;
        this.permissionQueryTimedOutAt = null;
    }

    async initialize(): Promise<boolean> {
        // Try to restore persisted directory handle
        const handle = await get(this.storageKey);
        if (handle && handle instanceof FileSystemDirectoryHandle) {
            this.directoryHandle = handle;
            this.rootPath = '/';
            this.resetPermissionCheckState();
            console.log(
                '[NativeAdapter]',
                `Restored directory handle (${this.storageKey}):`,
                handle.name
            );
            return true;
        }
        return false;
    }

    async selectDirectory(options?: {
        startIn?: FileSystemHandle;
    }): Promise<boolean> {
        const pickerOptions: {
            mode: 'readwrite';
            id: string;
            startIn?: FileSystemHandle;
        } = {
            mode: 'readwrite',
            id: this.storageKey
        };

        if (options?.startIn) {
            pickerOptions.startIn = options.startIn;
        }

        if (!isFileSystemAccessSupported()) {
            console.warn(
                '[NativeAdapter]',
                'Directory picker is not available in this browser'
            );
            return false;
        }

        let pickerPromise: Promise<FileSystemDirectoryHandle>;
        try {
            // Start the native picker in this turn so it stays in the user
            // gesture. Awaiting anything first (module load, IndexedDB) delays
            // or blocks Chrome's first showDirectoryPicker.
            pickerPromise = (
                window as unknown as {
                    showDirectoryPicker: (
                        options?: Record<string, unknown>
                    ) => Promise<FileSystemDirectoryHandle>;
                }
            ).showDirectoryPicker(pickerOptions);
        } catch (error: unknown) {
            return this._handleDirectoryPickerError(error);
        }

        try {
            const handle = await pickerPromise;
            this.directoryHandle = handle;
            this.rootPath = '/';
            this.resetPermissionCheckState();

            await set(this.storageKey, handle);
            await this.requestPermission();

            console.log(
                '[NativeAdapter]',
                `Selected directory (${this.storageKey}):`,
                handle.name
            );
            return true;
        } catch (error: unknown) {
            return this._handleDirectoryPickerError(error);
        }
    }

    private _handleDirectoryPickerError(error: unknown): false {
        const err = error as { name?: string };
        if (err.name === 'AbortError') {
            console.log('[NativeAdapter]', 'Directory selection cancelled');
            return false;
        }
        console.error('[NativeAdapter]', 'Error selecting directory:', error);
        throw error;
    }

    hasDirectory(): boolean {
        return this.directoryHandle !== null;
    }

    getDirectoryName(): string {
        return this.directoryHandle?.name || '';
    }

    isPermissionQueryTimedOut(): boolean {
        return this.permissionQueryTimedOutAt !== null;
    }

    async checkPermission(): Promise<PermissionState> {
        if (!this.directoryHandle) {
            return 'prompt';
        }
        if (
            this.permissionQueryTimedOutAt !== null &&
            Date.now() - this.permissionQueryTimedOutAt < 30_000
        ) {
            return 'prompt';
        }
        if (this.pendingPermissionCheck) {
            return this.pendingPermissionCheck;
        }
        const handle = this.directoryHandle;
        const check = (async (): Promise<PermissionState> => {
            let timeoutId: ReturnType<typeof setTimeout> | null = null;
            let settled = false;
            try {
                const queryPromise = (
                    handle as FileSystemDirectoryHandle & {
                        queryPermission: (descriptor: {
                            mode: 'read' | 'readwrite';
                        }) => Promise<PermissionState>;
                    }
                ).queryPermission({ mode: 'readwrite' });
                // If queryPermission resolves after a timeout, clear the
                // cooldown so subsequent checks see the real state.
                void queryPromise.then(
                    () => {
                        if (this.directoryHandle === handle) {
                            this.permissionQueryTimedOutAt = null;
                        }
                    },
                    () => undefined
                );
                // Don't start the timeout clock while Pyodide WASM is still
                // initializing on the main thread, so a busy boot never beats
                // a real 'granted' response.
                const timeoutPromise = new Promise<'timeout'>((resolve) => {
                    const armTimeout = () => {
                        if (settled) return;
                        timeoutId = setTimeout(() => resolve('timeout'), 2000);
                    };
                    const pyodideLoad =
                        typeof window !== 'undefined' &&
                        !window.pyodide &&
                        window.__pyodideLoadPromise;
                    if (pyodideLoad) {
                        void pyodideLoad.then(armTimeout, armTimeout);
                    } else {
                        armTimeout();
                    }
                });
                const permission = await Promise.race<
                    PermissionState | 'timeout'
                >([queryPromise, timeoutPromise]);
                settled = true;
                if (permission === 'timeout') {
                    if (this.directoryHandle === handle) {
                        this.permissionQueryTimedOutAt = Date.now();
                    }
                    console.warn(
                        '[NativeAdapter]',
                        `Timed out checking directory permission (${this.storageKey}); treating as prompt`
                    );
                    return 'prompt';
                }
                if (this.directoryHandle === handle) {
                    this.permissionQueryTimedOutAt = null;
                }
                return permission;
            } catch (error) {
                settled = true;
                console.error(
                    '[NativeAdapter]',
                    'Error checking permission:',
                    error
                );
                return 'denied';
            } finally {
                if (timeoutId !== null) {
                    clearTimeout(timeoutId);
                }
            }
        })();
        let tracked: Promise<PermissionState>;
        tracked = check.finally(() => {
            if (this.pendingPermissionCheck === tracked) {
                this.pendingPermissionCheck = null;
            }
        });
        this.pendingPermissionCheck = tracked;
        return tracked;
    }

    async requestPermission(): Promise<PermissionState> {
        if (!this.directoryHandle) {
            return 'prompt';
        }
        this.resetPermissionCheckState();
        try {
            const permission = await (
                this.directoryHandle as any
            ).requestPermission({ mode: 'readwrite' });
            console.log('[NativeAdapter]', 'Permission status:', permission);
            return permission;
        } catch (error) {
            console.error(
                '[NativeAdapter]',
                'Error requesting permission:',
                error
            );
            return 'denied';
        }
    }

    async getHandleAtPath(
        path: string
    ): Promise<FileSystemFileHandle | FileSystemDirectoryHandle> {
        if (!this.directoryHandle) {
            throw new Error('No directory selected');
        }

        // Normalize path
        const parts = path.split('/').filter(Boolean);
        if (parts.length === 0) {
            return this.directoryHandle;
        }

        let currentHandle: FileSystemDirectoryHandle = this.directoryHandle;

        for (let i = 0; i < parts.length - 1; i++) {
            currentHandle = await currentHandle.getDirectoryHandle(parts[i]);
        }

        const lastName = parts[parts.length - 1];
        try {
            return await currentHandle.getFileHandle(lastName);
        } catch {
            return await currentHandle.getDirectoryHandle(lastName);
        }
    }

    private async _buildFileInfo(
        itemPath: string,
        childHandle: FileSystemFileHandle | FileSystemDirectoryHandle
    ): Promise<FileInfo | null> {
        const is_dir = childHandle.kind === 'directory';
        let size = 0;
        let mtime = '';
        if (!is_dir && childHandle instanceof FileSystemFileHandle) {
            const stats = await this._readFileStats(childHandle);
            if (!stats) {
                return null;
            }
            size = stats.size;
            mtime = stats.mtime;
        }
        return { path: itemPath, is_dir, size, mtime, handle: childHandle };
    }

    async scanDirectory(path: string = '/'): Promise<Record<string, FileInfo>> {
        if (!this.directoryHandle) {
            return {};
        }

        try {
            const handle = await this.getHandleAtPath(path);
            if (!(handle instanceof FileSystemDirectoryHandle)) {
                return {};
            }

            const items: Record<string, FileInfo> = {};

            for await (const [name, childHandle] of (handle as any).entries()) {
                const itemPath = path === '/' ? `/${name}` : `${path}/${name}`;
                const info = await this._buildFileInfo(itemPath, childHandle);
                if (info) {
                    items[name] = info;
                }
            }

            return items;
        } catch (error: any) {
            console.error(
                '[NativeAdapter]',
                'Error scanning directory:',
                error
            );
            return {};
        }
    }

    async readFile(path: string): Promise<string | Uint8Array> {
        const handle = await this.getHandleAtPath(path);
        if (!(handle instanceof FileSystemFileHandle)) {
            throw new Error('Path is not a file');
        }

        const file = await handle.getFile();
        const arrayBuffer = await file.arrayBuffer();
        return new Uint8Array(arrayBuffer);
    }

    private async _readFileStats(
        handle: FileSystemFileHandle
    ): Promise<{ size: number; mtime: string } | null> {
        try {
            const file = await handle.getFile();
            return {
                size: file.size,
                mtime: new Date(file.lastModified).toISOString()
            };
        } catch {
            return null;
        }
    }

    private async _resolveDirectoryParts(
        parts: string[],
        create: boolean
    ): Promise<FileSystemDirectoryHandle> {
        if (!this.directoryHandle) {
            throw new Error('No directory selected');
        }
        let currentHandle: FileSystemDirectoryHandle = this.directoryHandle;
        for (const part of parts) {
            currentHandle = await currentHandle.getDirectoryHandle(
                part,
                create ? { create: true } : undefined
            );
        }
        return currentHandle;
    }

    private _splitParentAndName(path: string): {
        parts: string[];
        name: string;
    } {
        const parts = path.split('/').filter(Boolean);
        const name = parts.pop();
        if (!name) {
            throw new Error('Invalid file path');
        }
        return { parts, name };
    }

    async writeFile(path: string, content: string | Uint8Array): Promise<void> {
        if (!this.directoryHandle) {
            throw new Error('No directory selected');
        }

        const { parts, name: fileName } = this._splitParentAndName(path);

        const parentHandle = await this._resolveDirectoryParts(parts, true);

        const fileHandle = await parentHandle.getFileHandle(fileName, {
            create: true
        });

        const writable = await fileHandle.createWritable();
        try {
            if (typeof content === 'string') {
                await writable.write(content);
            } else {
                await writable.write(new Uint8Array(content as any));
            }
            await writable.close();
        } catch (error) {
            await writable.abort?.().catch(() => undefined);
            throw error;
        }
    }

    async createFolder(path: string): Promise<void> {
        const parts = path.split('/').filter(Boolean);
        await this._resolveDirectoryParts(parts, true);
    }

    async deleteItem(path: string, isDir: boolean): Promise<void> {
        const { parts, name: fileName } = this._splitParentAndName(path);
        const currentHandle = await this._resolveDirectoryParts(parts, false);

        await currentHandle.removeEntry(fileName, { recursive: isDir });
    }

    async renameItem(
        oldPath: string,
        newName: string,
        isDir: boolean
    ): Promise<void> {
        const { parts, name: oldName } = this._splitParentAndName(oldPath);

        // Get parent directory handle
        const parentHandle = await this._resolveDirectoryParts(parts, false);

        // File System Access API doesn't have a rename method
        // We need to use move() which is available in modern browsers
        const sourceHandle = isDir
            ? await parentHandle.getDirectoryHandle(oldName)
            : await parentHandle.getFileHandle(oldName);

        // Use the move() method (Chrome 110+)
        if ('move' in sourceHandle) {
            await (sourceHandle as any).move(newName);
        } else {
            throw new Error(
                'Rename not supported in this browser. Please use Chrome 110+ or Edge 110+.'
            );
        }
    }

    async getFileHandle(path: string): Promise<FileSystemFileHandle | null> {
        try {
            const handle = await this.getHandleAtPath(path);
            if (handle instanceof FileSystemFileHandle) {
                return handle;
            }
        } catch (error) {
            console.error(
                '[NativeAdapter]',
                'Error getting file handle:',
                error
            );
        }
        return null;
    }

    async fileExists(path: string): Promise<boolean> {
        try {
            await this.getHandleAtPath(path);
            return true;
        } catch (error) {
            return false;
        }
    }

    /**
     * Recursively list all files in a directory up to maxDepth levels
     * @param path Starting path
     * @param maxDepth Maximum depth to traverse (default 3)
     * @returns Array of FileInfo for all files found
     */
    async listFilesRecursive(
        path: string = '/',
        maxDepth: number = 3
    ): Promise<FileInfo[]> {
        if (!this.directoryHandle) {
            return [];
        }

        const results: FileInfo[] = [];

        const scanDir = async (
            dirPath: string,
            depth: number
        ): Promise<void> => {
            if (depth > maxDepth) return;

            try {
                const handle = await this.getHandleAtPath(dirPath);
                if (!(handle instanceof FileSystemDirectoryHandle)) {
                    return;
                }

                for await (const [name, childHandle] of (
                    handle as any
                ).entries()) {
                    const itemPath =
                        dirPath === '/' ? `/${name}` : `${dirPath}/${name}`;
                    if (childHandle.kind === 'directory') {
                        await scanDir(itemPath, depth + 1);
                    } else {
                        const info = await this._buildFileInfo(
                            itemPath,
                            childHandle
                        );
                        if (info) {
                            results.push(info);
                        }
                    }
                }
            } catch (error) {
                // Directory doesn't exist or can't be read
                console.log(
                    '[NativeAdapter]',
                    `Cannot scan ${dirPath}:`,
                    error
                );
            }
        };

        await scanDir(path, 1);
        return results;
    }
}

// Check if File System Access API is supported
export function isFileSystemAccessSupported(): boolean {
    return (
        typeof (window as Window & { showDirectoryPicker?: unknown })
            .showDirectoryPicker === 'function'
    );
}
