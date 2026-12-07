import {
    CharacterSetPluginManager,
    characterSetPluginManager
} from '../js/character-set-plugin-manager';
import { fontDestinationPluginManager } from '../js/font-destination-plugin-manager';
import { settingsFolder } from '../js/settings-folder';

describe('CharacterSetPluginManager', () => {
    beforeEach(() => {
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                wheels: ['counterpunch_hyperglot-0.8.1-py3-none-any.whl']
            })
        });
        window.pyodide = {
            loadPackage: jest.fn().mockResolvedValue(undefined),
            runPythonAsync: jest.fn(async (code) => {
                if (code.includes('provider.characters')) {
                    return JSON.stringify([
                        {
                            codepoint: 65,
                            level: 'essential',
                            level_rank: 0,
                            categories: ['base']
                        }
                    ]);
                }
                if (code.includes('entry_points(group=')) {
                    return JSON.stringify([
                        {
                            id: 'org.rosettatype.hyperglot',
                            name: 'Hyperglot',
                            version: '0.8.1',
                            tree: [
                                {
                                    id: 'eng',
                                    label: 'English',
                                    selectable: false,
                                    children: [
                                        {
                                            id: 'eng/0',
                                            label: 'Latin',
                                            selectable: true
                                        }
                                    ]
                                }
                            ]
                        }
                    ]);
                }
                return '';
            })
        };
    });

    it('loads providers and queries selected character sets', async () => {
        const manager = new CharacterSetPluginManager();

        await manager.ensureReady();

        expect(manager.getProviders()).toEqual([
            expect.objectContaining({
                id: 'org.rosettatype.hyperglot',
                tree: [
                    expect.objectContaining({
                        children: [expect.objectContaining({ id: 'eng/0' })]
                    })
                ]
            })
        ]);
        await expect(
            manager.getCharacters(
                'org.rosettatype.hyperglot',
                ['eng/0'],
                ['essential']
            )
        ).resolves.toEqual([
            expect.objectContaining({ codepoint: 65, level: 'essential' })
        ]);
    });

    it('keeps the facets a provider declares and the values on its sets', async () => {
        window.pyodide.runPythonAsync.mockImplementation(async (code) => {
            if (code.includes('entry_points(group=')) {
                return JSON.stringify([
                    {
                        id: 'org.rosettatype.hyperglot',
                        name: 'Hyperglot',
                        version: '0.8.1',
                        facets: [
                            { id: 'writing_script', label: 'Writing script' },
                            { id: '', label: 'Broken' }
                        ],
                        tree: [
                            {
                                id: 'urd',
                                label: 'Urdu',
                                selectable: false,
                                children: [
                                    {
                                        id: 'urd/0',
                                        label: 'Arabic',
                                        selectable: true,
                                        facets: {
                                            writing_script: ['Arabic', 7],
                                            empty: [],
                                            junk: 'Arabic'
                                        }
                                    }
                                ]
                            }
                        ]
                    }
                ]);
            }
            return '';
        });
        const manager = new CharacterSetPluginManager();

        await manager.ensureReady();

        const [provider] = manager.getProviders();
        expect(provider.facets).toEqual([
            { id: 'writing_script', label: 'Writing script' }
        ]);
        expect(provider.tree[0].facets).toBeUndefined();
        expect(provider.tree[0].children[0].facets).toEqual({
            writing_script: ['Arabic']
        });
    });

    it('loads defined members for each character set', async () => {
        window.pyodide.runPythonAsync.mockImplementation(async (code) => {
            if (code.includes('provider.members_by_set')) {
                return JSON.stringify({
                    'eng/0': {
                        codepoints: [65, 66, -1, 'nope'],
                        glyph_names: ['A', '']
                    }
                });
            }
            if (code.includes('entry_points(group=')) {
                return JSON.stringify([]);
            }
            return '';
        });
        const manager = new CharacterSetPluginManager();
        await manager.ensureReady();

        await expect(
            manager.getMembersBySet('org.rosettatype.hyperglot', ['eng/0'], [])
        ).resolves.toEqual({
            'eng/0': { codepoints: [65, 66], glyphNames: ['A'] }
        });
    });

    it('re-discovers providers after invalidate and drops uninstalled ones', async () => {
        let installed = [
            {
                id: 'org.example.alpha',
                name: 'Alpha',
                version: '1.0.0',
                tree: []
            }
        ];
        window.pyodide.runPythonAsync.mockImplementation(async (code) => {
            if (code.includes('entry_points(group=')) {
                return JSON.stringify(installed);
            }
            return '';
        });

        const manager = new CharacterSetPluginManager();
        await manager.ensureReady();
        expect(manager.getProviders().map((p) => p.id)).toEqual([
            'org.example.alpha'
        ]);

        installed = [
            {
                id: 'org.example.beta',
                name: 'Beta',
                version: '2.0.0',
                tree: []
            }
        ];
        manager.invalidate();
        expect(manager.getProviders()).toEqual([]);

        await manager.ensureReady();
        expect(manager.getProviders().map((p) => p.id)).toEqual([
            'org.example.beta'
        ]);
    });

    it('discards stale in-flight load results when invalidated mid-flight', async () => {
        let resolveFirstLoad;
        let loadCall = 0;
        window.pyodide.runPythonAsync.mockImplementation((code) => {
            if (code.includes('entry_points(group=')) {
                loadCall += 1;
                if (loadCall === 1) {
                    return new Promise((resolve) => {
                        resolveFirstLoad = resolve;
                    });
                }
                return Promise.resolve(
                    JSON.stringify([
                        {
                            id: 'org.example.fresh',
                            name: 'Fresh',
                            version: '2.0.0',
                            tree: []
                        }
                    ])
                );
            }
            return Promise.resolve('');
        });

        const manager = new CharacterSetPluginManager();
        const firstLoad = manager.ensureReady();
        await Promise.resolve();

        manager.invalidate();
        resolveFirstLoad(
            JSON.stringify([
                {
                    id: 'org.example.stale',
                    name: 'Stale',
                    version: '1.0.0',
                    tree: []
                }
            ])
        );
        await firstLoad;

        expect(manager.getProviders()).toEqual([]);

        await manager.ensureReady();
        expect(manager.getProviders().map((p) => p.id)).toEqual([
            'org.example.fresh'
        ]);
    });

    it('invalidates characterSetPluginManager on wheel install and uninstall', async () => {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const digestBytes = new Uint8Array(32).fill(0xab);
        const expectedSha = 'ab'.repeat(32);
        const originalSubtle = global.crypto?.subtle;
        Object.defineProperty(global.crypto, 'subtle', {
            configurable: true,
            value: {
                digest: jest.fn(async () => digestBytes.buffer)
            }
        });
        window.pyodide.FS = {
            mkdirTree: jest.fn(),
            writeFile: jest.fn(),
            unlink: jest.fn()
        };
        const fakeAdapter = {
            readFile: jest.fn(async () => {
                throw new Error('not found');
            }),
            writeFile: jest.fn(async () => undefined),
            deleteItem: jest.fn(async () => undefined),
            scanDirectory: jest.fn(async () => ({})),
            checkPermission: jest.fn(async () => 'granted')
        };
        const readySpy = jest
            .spyOn(settingsFolder, 'isReady')
            .mockResolvedValue(true);
        const adapterSpy = jest
            .spyOn(settingsFolder, 'getAdapter')
            .mockReturnValue(fakeAdapter);
        const invalidateSpy = jest.spyOn(
            characterSetPluginManager,
            'invalidate'
        );

        try {
            await fontDestinationPluginManager.installVerifiedWheel(
                'custom_charset-1.0.0-py3-none-any.whl',
                bytes,
                expectedSha
            );
            expect(invalidateSpy).toHaveBeenCalledTimes(1);

            await fontDestinationPluginManager.uninstall(
                '/Plugins/custom_charset-1.0.0-py3-none-any.whl'
            );
            expect(invalidateSpy).toHaveBeenCalledTimes(2);
        } finally {
            invalidateSpy.mockRestore();
            adapterSpy.mockRestore();
            readySpy.mockRestore();
            Object.defineProperty(global.crypto, 'subtle', {
                configurable: true,
                value: originalSubtle
            });
        }
    });
});
