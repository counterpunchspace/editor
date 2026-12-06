/**
 * Cycle 69 Compile & Storage Pipeline Audit Fixes (CM-1 – CM-2):
 * - CM-1 (P0): Save As (`saveCurrentFontAs` → `saveCurrentFontAsIn`) from a
 *   cloud font to a non-cloud destination must call
 *   `window.cloudPlugin?.disconnectFromRoom?.()` after the write succeeds (and
 *   never on write failure), and leaving `'disk'` for a non-disk destination
 *   must call `diskPlugin.detachDocument()`.
 * - CM-2 (P1): Updating a plugin wheel via `installVerifiedWheel` or `install`
 *   must delete superseded `.whl` files for the same distribution after
 *   Pyodide install succeeds (preserving rollback on failure), and
 *   `installedVersionFromFilename` must return the highest valid semver when
 *   multiple wheels exist.
 */

const crypto = require('crypto');
const { OpenedFont } = require('../js/font-manager');
const { saveCurrentFontAs } = require('../js/font-files');
const {
    FilesystemPlugin,
    pluginRegistry
} = require('../js/filesystem-plugins');
const {
    FontDestinationPluginManager
} = require('../js/font-destination-plugin-manager');
const { settingsFolder } = require('../js/settings-folder');
const {
    installedVersionFromFilename
} = require('../js/installed-plugin-manager');

class StubFilesystemPlugin extends FilesystemPlugin {
    constructor(id, { failWrite = false } = {}) {
        super();
        this._id = id;
        this._failWrite = failWrite;
        this.writes = [];
        this.afterSave = jest.fn(async () => undefined);
    }

    getId() {
        return this._id;
    }

    getName() {
        return this._id;
    }

    getAdapter() {
        return {
            writeFile: jest.fn(async (path, content) => {
                if (this._failWrite) {
                    throw new Error('simulated disk write failure');
                }
                this.writes.push({ path, content });
            }),
            getFileHandle: jest.fn(async () => null)
        };
    }
}

function sha256Hex(bytes) {
    return crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

describe('Cycle 69 Compile & Storage Audit Fixes (CM-1 – CM-2)', () => {
    let origFontManager;
    let origCloudPlugin;
    let origPyodide;
    let origFetch;
    let origCryptoSubtle;
    let origSettingsGetAdapter;
    let origSettingsIsReady;

    beforeEach(() => {
        origFontManager = window.fontManager;
        origCloudPlugin = window.cloudPlugin;
        origPyodide = window.pyodide;
        origFetch = global.fetch;
        origCryptoSubtle = global.crypto?.subtle;
        origSettingsGetAdapter = settingsFolder.getAdapter;
        origSettingsIsReady = settingsFolder.isReady;

        if (!global.crypto || !global.crypto.subtle) {
            Object.defineProperty(global, 'crypto', {
                configurable: true,
                value: {
                    ...(global.crypto || {}),
                    subtle: {
                        digest: async (_alg, buffer) =>
                            new Uint8Array(
                                crypto
                                    .createHash('sha256')
                                    .update(Buffer.from(buffer))
                                    .digest()
                            ).buffer
                    }
                }
            });
        }
    });

    afterEach(() => {
        window.fontManager = origFontManager;
        window.cloudPlugin = origCloudPlugin;
        window.pyodide = origPyodide;
        global.fetch = origFetch;
        if (origCryptoSubtle && global.crypto) {
            Object.defineProperty(global.crypto, 'subtle', {
                configurable: true,
                value: origCryptoSubtle
            });
        }
        settingsFolder.getAdapter = origSettingsGetAdapter;
        settingsFolder.isReady = origSettingsIsReady;
        jest.restoreAllMocks();
    });

    test('CM-1a: single-file Save As from cloud to disk disconnects cloudPlugin after write succeeds', async () => {
        const disconnectFromRoom = jest.fn();
        window.cloudPlugin = { disconnectFromRoom };

        const cloudSource = new StubFilesystemPlugin('cloud');
        const diskTarget = new StubFilesystemPlugin('disk');
        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            'cloud://asset-123',
            cloudSource
        );
        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => false,
            updateFontDisplay: jest.fn(async () => undefined),
            updateDirtyIndicator: jest.fn(async () => undefined)
        };

        await saveCurrentFontAs(diskTarget, '/LocalCopy.babelfont', {
            exists: false
        });

        expect(diskTarget.writes).toHaveLength(1);
        expect(font.sourcePlugin).toBe(diskTarget);
        expect(disconnectFromRoom).toHaveBeenCalledTimes(1);
    });

    test('CM-1b: folder-format Save As (.ufo) from cloud to disk disconnects cloudPlugin after save succeeds', async () => {
        const disconnectFromRoom = jest.fn();
        window.cloudPlugin = { disconnectFromRoom };

        const cloudSource = new StubFilesystemPlugin('cloud');
        const diskTarget = new StubFilesystemPlugin('disk');
        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            'cloud://asset-456',
            cloudSource
        );
        font.save = jest.fn(async () => undefined);

        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => false,
            updateFontDisplay: jest.fn(async () => undefined),
            updateDirtyIndicator: jest.fn(async () => undefined)
        };

        await saveCurrentFontAs(diskTarget, '/LocalCopy.ufo', {
            exists: false
        });

        expect(font.save).toHaveBeenCalledTimes(1);
        expect(font.sourcePlugin).toBe(diskTarget);
        expect(disconnectFromRoom).toHaveBeenCalledTimes(1);
    });

    test('CM-1c: failed Save As from cloud to disk does NOT disconnect cloudPlugin', async () => {
        const disconnectFromRoom = jest.fn();
        window.cloudPlugin = { disconnectFromRoom };

        const cloudSource = new StubFilesystemPlugin('cloud');
        const failingDiskTarget = new StubFilesystemPlugin('disk', {
            failWrite: true
        });
        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            'cloud://asset-789',
            cloudSource
        );
        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => false,
            updateFontDisplay: jest.fn(async () => undefined),
            updateDirtyIndicator: jest.fn(async () => undefined)
        };

        await expect(
            saveCurrentFontAs(failingDiskTarget, '/LocalCopy.babelfont', {
                exists: false
            })
        ).rejects.toThrow('simulated disk write failure');

        expect(disconnectFromRoom).not.toHaveBeenCalled();
        expect(font.sourcePlugin).toBe(cloudSource);
    });

    test('CM-1d: Save As from disk to memory detaches diskPlugin document', async () => {
        const diskPlugin = pluginRegistry.get('disk');
        const detachSpy = jest
            .spyOn(diskPlugin, 'detachDocument')
            .mockImplementation(() => undefined);

        const diskSource = new StubFilesystemPlugin('disk');
        const memoryTarget = new StubFilesystemPlugin('memory');
        const font = new OpenedFont(
            JSON.stringify({ glyphs: [], masters: [], axes: [] }),
            '/Font.babelfont',
            diskSource
        );
        window.fontManager = {
            currentFont: font,
            isLocalSparseFont: () => false,
            updateFontDisplay: jest.fn(async () => undefined),
            updateDirtyIndicator: jest.fn(async () => undefined)
        };

        await saveCurrentFontAs(memoryTarget, '/Copy.babelfont', {
            exists: false
        });

        expect(detachSpy).toHaveBeenCalledTimes(1);

        // Saving disk -> disk must NOT detach the newly attached disk document.
        detachSpy.mockClear();
        const diskTarget = new StubFilesystemPlugin('disk');
        font.sourcePlugin = diskSource;
        await saveCurrentFontAs(diskTarget, '/Copy2.babelfont', {
            exists: false
        });
        expect(detachSpy).not.toHaveBeenCalled();
    });

    test('CM-2a: installVerifiedWheel deletes superseded wheel versions for the same distribution after install succeeds', async () => {
        const files = new Map([
            [
                '/Plugins/my_plugin-1.0.0-py3-none-any.whl',
                new Uint8Array([1, 0, 0])
            ],
            [
                '/Plugins/other_plugin-1.0.0-py3-none-any.whl',
                new Uint8Array([9, 9, 9])
            ]
        ]);
        const adapter = {
            checkPermission: jest.fn(async () => 'granted'),
            readFile: jest.fn(async (path) => {
                if (!files.has(path)) throw new Error('ENOENT');
                return files.get(path);
            }),
            writeFile: jest.fn(async (path, content) => {
                files.set(path, content);
            }),
            deleteItem: jest.fn(async (path) => {
                files.delete(path);
            }),
            scanDirectory: jest.fn(async () =>
                Object.fromEntries(
                    [...files.keys()].map((path) => [
                        path.split('/').pop(),
                        { path, is_dir: false }
                    ])
                )
            )
        };
        settingsFolder.getAdapter = jest.fn(() => adapter);
        settingsFolder.isReady = jest.fn(async () => true);

        window.pyodide = {
            FS: {
                mkdirTree: jest.fn(),
                writeFile: jest.fn(),
                unlink: jest.fn()
            },
            runPythonAsync: jest.fn(async () => undefined)
        };

        const manager = new FontDestinationPluginManager();
        const newBytes = new Uint8Array([2, 0, 0]);
        await manager.installVerifiedWheel(
            'my_plugin-2.0.0-py3-none-any.whl',
            newBytes,
            sha256Hex(newBytes)
        );

        expect(adapter.deleteItem).toHaveBeenCalledWith(
            '/Plugins/my_plugin-1.0.0-py3-none-any.whl',
            false
        );
        expect(files.has('/Plugins/my_plugin-2.0.0-py3-none-any.whl')).toBe(
            true
        );
        expect(files.has('/Plugins/my_plugin-1.0.0-py3-none-any.whl')).toBe(
            false
        );
        expect(files.has('/Plugins/other_plugin-1.0.0-py3-none-any.whl')).toBe(
            true
        );
    });

    test('CM-2b: installVerifiedWheel preserves existing older wheel on Pyodide install failure', async () => {
        const files = new Map([
            [
                '/Plugins/my_plugin-1.0.0-py3-none-any.whl',
                new Uint8Array([1, 0, 0])
            ]
        ]);
        const adapter = {
            checkPermission: jest.fn(async () => 'granted'),
            readFile: jest.fn(async (path) => {
                if (!files.has(path)) throw new Error('ENOENT');
                return files.get(path);
            }),
            writeFile: jest.fn(async (path, content) => {
                files.set(path, content);
            }),
            deleteItem: jest.fn(async (path) => {
                files.delete(path);
            }),
            scanDirectory: jest.fn(async () =>
                Object.fromEntries(
                    [...files.keys()].map((path) => [
                        path.split('/').pop(),
                        { path, is_dir: false }
                    ])
                )
            )
        };
        settingsFolder.getAdapter = jest.fn(() => adapter);
        settingsFolder.isReady = jest.fn(async () => true);

        window.pyodide = {
            FS: {
                mkdirTree: jest.fn(),
                writeFile: jest.fn(),
                unlink: jest.fn()
            },
            runPythonAsync: jest.fn(async () => {
                throw new Error('micropip install failed');
            })
        };

        const manager = new FontDestinationPluginManager();
        const badBytes = new Uint8Array([2, 0, 0]);
        await expect(
            manager.installVerifiedWheel(
                'my_plugin-2.0.0-py3-none-any.whl',
                badBytes,
                sha256Hex(badBytes)
            )
        ).rejects.toThrow('micropip install failed');

        expect(files.has('/Plugins/my_plugin-1.0.0-py3-none-any.whl')).toBe(
            true
        );
        expect(files.has('/Plugins/my_plugin-2.0.0-py3-none-any.whl')).toBe(
            false
        );
    });

    test('CM-2c: install(manifest) deletes superseded wheel versions after discovery succeeds', async () => {
        const files = new Map([
            [
                '/Plugins/example-1.0.0-py3-none-any.whl',
                new Uint8Array([1, 0, 0])
            ]
        ]);
        const adapter = {
            checkPermission: jest.fn(async () => 'granted'),
            requestPermission: jest.fn(async () => 'granted'),
            fileExists: jest.fn(async () => true),
            writeFile: jest.fn(async (path, content) => {
                files.set(path, content);
            }),
            deleteItem: jest.fn(async (path) => {
                files.delete(path);
            }),
            scanDirectory: jest.fn(async () =>
                Object.fromEntries(
                    [...files.keys()].map((path) => [
                        path.split('/').pop(),
                        { path, is_dir: false }
                    ])
                )
            )
        };
        settingsFolder.getAdapter = jest.fn(() => adapter);
        settingsFolder.isReady = jest.fn(async () => true);

        const newBytes = new Uint8Array([2, 0, 0]);
        const checksum = sha256Hex(newBytes);
        global.fetch = jest.fn(async (url) => {
            if (String(url).includes('/releases/latest')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        assets: [
                            {
                                name: 'example-2.0.0-py3-none-any.whl',
                                browser_download_url: 'https://example.test/whl'
                            },
                            {
                                name: 'example-2.0.0-py3-none-any.whl.sha256',
                                browser_download_url: 'https://example.test/sha'
                            }
                        ]
                    })
                };
            }
            if (String(url).includes('.sha256')) {
                return {
                    ok: true,
                    status: 200,
                    text: async () =>
                        `${checksum}  example-2.0.0-py3-none-any.whl\n`
                };
            }
            return {
                ok: true,
                status: 200,
                arrayBuffer: async () =>
                    newBytes.buffer.slice(
                        newBytes.byteOffset,
                        newBytes.byteOffset + newBytes.byteLength
                    )
            };
        });

        window.pyodide = {
            FS: {
                mkdirTree: jest.fn(),
                writeFile: jest.fn(),
                unlink: jest.fn()
            },
            runPythonAsync: jest.fn(async (code) => {
                if (code.includes('entry_points')) {
                    return {
                        destinations: [
                            {
                                pluginId: 'example',
                                name: 'Example',
                                description: 'Example destination',
                                destinationUrl: 'https://example.com/receiver',
                                targetOrigin: 'https://example.com',
                                repositoryUrl:
                                    'https://github.com/example/repository'
                            }
                        ],
                        errors: []
                    };
                }
                return undefined;
            })
        };

        const manager = new FontDestinationPluginManager();
        await manager.install({
            packageName: 'example',
            entryPoint: 'example',
            pluginId: 'example',
            name: 'Example',
            description: 'Example destination',
            destinationUrl: 'https://example.com/receiver',
            targetOrigin: 'https://example.com',
            repositoryUrl: 'https://github.com/example/repository',
            imageUrl: null,
            releaseRepository: 'example/repository',
            wheelAssetPrefix: 'example-',
            checksumAssetSuffix: '.sha256'
        });

        expect(files.has('/Plugins/example-2.0.0-py3-none-any.whl')).toBe(true);
        expect(files.has('/Plugins/example-1.0.0-py3-none-any.whl')).toBe(
            false
        );
    });

    test('CM-2d: installedVersionFromFilename returns the highest valid semver across duplicate wheels', () => {
        expect(
            installedVersionFromFilename('my-plugin', [
                '/Plugins/my_plugin-1.0.0-py3-none-any.whl',
                '/Plugins/my_plugin-2.0.0-py3-none-any.whl',
                '/Plugins/my_plugin-1.10.0-py3-none-any.whl'
            ])
        ).toBe('2.0.0');

        expect(
            installedVersionFromFilename('my-plugin', [
                '/Plugins/my_plugin-1.2.0-py3-none-any.whl',
                '/Plugins/my_plugin-1.10.0-py3-none-any.whl'
            ])
        ).toBe('1.10.0');

        expect(
            installedVersionFromFilename('my-plugin', [
                '/Plugins/other_plugin-3.0.0-py3-none-any.whl'
            ])
        ).toBeNull();
    });
});
