/**
 * @jest-environment jsdom
 */
// CW-43: feature files next to a UFO reach the loader if the user gave access
// to them, and nothing outside of that does.

jest.mock('../js/source-wasm-ops', () => ({ callSourceWasmOp: jest.fn() }));
jest.mock('../js/font-windows/document-store', () => ({
    allGrantedFolders: jest.fn(async () => [])
}));

// The setup has loaded some of them without the mocks.
jest.resetModules();

const { callSourceWasmOp } = require('../js/source-wasm-ops');
const { allGrantedFolders } = require('../js/font-windows/document-store');
const { describeUnread, readFolderSource } = require('../js/folder-source');
const { resolveRelativePath } = require('../js/relative-path');
const {
    DocumentRootAdapter
} = require('../js/font-windows/document-root-adapter');
const {
    GitHubAdapter
} = require('../js/filesystem-plugins/plugins/github-adapter');

const text = (bytes) => new TextDecoder().decode(bytes);

class FileHandle {
    kind = 'file';
    constructor(name, content) {
        this.name = name;
        this.content = content;
    }
    async getFile() {
        // Of this realm, or else `new Uint8Array` takes it for an empty list.
        const bytes = Uint8Array.from(new TextEncoder().encode(this.content));
        return { lastModified: 0, arrayBuffer: async () => bytes.buffer };
    }
}

/** A directory handle over nested objects; strings are files. */
class DirectoryHandle {
    kind = 'directory';
    constructor(name, tree) {
        this.name = name;
        this.children = new Map(
            Object.entries(tree).map(([child, content]) => [
                child,
                typeof content === 'string'
                    ? new FileHandle(child, content)
                    : new DirectoryHandle(child, content)
            ])
        );
    }
    async child(name, type) {
        const child = this.children.get(name);
        if (!(child instanceof type)) throw new Error(`${name} not found`);
        return child;
    }
    getDirectoryHandle(name) {
        return this.child(name, DirectoryHandle);
    }
    getFileHandle(name) {
        return this.child(name, FileHandle);
    }
    async *entries() {
        yield* this.children.entries();
    }
    async resolve(handle) {
        for (const [name, child] of this.children) {
            if (child === handle) return [name];
            const path = await child.resolve?.(handle);
            if (path) return [name, ...path];
        }
        return null;
    }
    async queryPermission() {
        return 'granted';
    }
}

/** Reports the includes of the features as babelfont does, in one place. */
function findIncludes(_op, [json]) {
    const { format, ufoDirs, paths, texts } = JSON.parse(json);
    const includes = [];
    const places = [];
    const ufo = format === 'ufo' ? '' : `${ufoDirs[0]}/`;
    const visit = (code) => {
        for (const [, name] of code.matchAll(/include\((.*)\)/g)) {
            const place = `${ufo}../${name}`
                .replace(/[^/]+\.ufo\/\.\.\//, '')
                .replace(/^[^./]+\/\.\.\//, '');
            if (paths.includes(place)) visit(texts[place]);
            else {
                includes.push(name);
                places.push(place);
            }
        }
    };
    visit(texts[`${ufo}features.fea`]);
    return { files: [], missing: [], includes, include_places: places };
}

beforeEach(() => {
    global.FileSystemFileHandle = FileHandle;
    global.FileSystemDirectoryHandle = DirectoryHandle;
    allGrantedFolders.mockResolvedValue([]);
    callSourceWasmOp.mockImplementation(async (op, args) =>
        op === 'designspace_source_files'
            ? JSON.stringify(['ufos/Font.ufo'])
            : JSON.stringify(findIncludes(op, args))
    );
});

afterEach(() => {
    delete global.FileSystemFileHandle;
    delete global.FileSystemDirectoryHandle;
});

function attach(repository, path, withParent) {
    const parts = path.split('/');
    const name = parts.pop();
    let parent = repository;
    for (const part of parts) parent = parent.children.get(part);
    const adapter = new DocumentRootAdapter();
    adapter.attach({
        name,
        handle: parent.children.get(name),
        parent: withParent ? parent : undefined
    });
    return adapter;
}

const repository = () =>
    new DirectoryHandle('repository', {
        'secret.fea': '# secret',
        'shared': { 'kern.fea': '# kern' },
        'sources': {
            'liga.fea': 'include(mark.fea)',
            'mark.fea': '# mark',
            'Font.ufo': {
                'features.fea':
                    'include(liga.fea)\ninclude(../shared/kern.fea)\n'
            }
        }
    });

test('a UFO in a folder the user opened gets the files next to it', async () => {
    const adapter = attach(repository(), 'sources/Font.ufo', true);
    const { entries, state } = await readFolderSource(
        adapter,
        '/Font.ufo',
        'ufo'
    );
    expect(text(entries['../liga.fea'])).toBe('include(mark.fea)');
    expect(text(entries['../mark.fea'])).toBe('# mark');
    // Above the folder the user opened.
    expect(state.unread.includes).toEqual(['../shared/kern.fea']);
    // Not of the source: a save never compares, writes or deletes it.
    expect(state.has('../liga.fea')).toBe(false);
    expect(state.managedPaths()).toEqual(['features.fea']);
    expect(Object.keys(state.layoutEntries())).toEqual(['features.fea']);
});

test('a UFO opened by itself opens without them and says so', async () => {
    const adapter = attach(repository(), 'sources/Font.ufo', false);
    const { entries, state } = await readFolderSource(
        adapter,
        '/Font.ufo',
        'ufo'
    );
    expect(Object.keys(entries)).toEqual(['features.fea']);
    expect(describeUnread(state.unread)).toBe(
        'The font’s features include 2 files that Counterpunch can’t read: liga.fea, ../shared/kern.fea. The include statements stay in the feature code. To use the files, open the folder that has both them and the font.'
    );
    expect(
        describeUnread({ files: [], missing: [], includes: ['liga.fea'] })
    ).toBe(
        'The font’s features include a file that Counterpunch can’t read: liga.fea. The include statement stays in the feature code. To use the file, open the folder that has both it and the font.'
    );
});

test.each([true, false])(
    'a granted folder that holds the font is searched, but nothing above it',
    async (withParent) => {
        const all = repository();
        const adapter = attach(all, 'sources/Font.ufo', withParent);
        allGrantedFolders.mockResolvedValue([{ handle: all }]);
        const { entries, state } = await readFolderSource(
            adapter,
            '/Font.ufo',
            'ufo'
        );
        expect(text(entries['../../shared/kern.fea'])).toBe('# kern');
        expect(state.unread.includes).toEqual([]);

        allGrantedFolders.mockResolvedValue([
            { handle: all.children.get('sources') },
            { handle: all.children.get('shared') }
        ]);
        for (const escape of ['../../secret.fea', '../../../secret.fea'])
            await expect(
                adapter.readNearby('/Font.ufo', escape)
            ).resolves.toBeNull();
    }
);

test('a designspace gets the files next to its UFOs', async () => {
    const folder = new DirectoryHandle('folder', {
        'Font.designspace': '<designspace/>',
        'ufos': {
            'liga.fea': '# liga',
            'Font.ufo': { 'features.fea': 'include(liga.fea)' }
        }
    });
    const { entries, state } = await readFolderSource(
        attach(folder, 'Font.designspace', true),
        '/Font.designspace',
        'designspace'
    );
    expect(text(entries['ufos/liga.fea'])).toBe('# liga');
    expect(state.unread.includes).toEqual([]);
    expect(state.has('ufos/liga.fea')).toBe(false);
});

test('a font on GitHub never reads another repository', async () => {
    const adapter = new GitHubAdapter({});
    adapter.resolvePath = async () => ({
        prefix: '/o/r',
        relative: 'sources/Font.ufo'
    });
    adapter.readFile = jest.fn(async () => '# found');
    adapter.fileExists = jest.fn(async (path) => !path.endsWith('gone.fea'));
    await expect(
        adapter.readNearby('/o/r/sources/Font.ufo', '../../shared/a.fea')
    ).resolves.toBe('# found');
    expect(adapter.readFile).toHaveBeenCalledWith('/o/r/shared/a.fea');
    await expect(
        adapter.readNearby('/o/r/sources/Font.ufo', '../../../other/a.fea')
    ).resolves.toBeNull();
    // A failed read would make the adapter use GitHub’s API from then on.
    await expect(
        adapter.readNearby('/o/r/sources/Font.ufo', '../gone.fea')
    ).resolves.toBeNull();
    expect(adapter.readFile).toHaveBeenCalledTimes(1);
});

test('relative paths end at the root', () => {
    expect(resolveRelativePath('/a/Font.ufo', '../b/./c.fea')).toBe(
        'a/b/c.fea'
    );
    expect(resolveRelativePath('/Font.ufo', '../c.fea')).toBe('c.fea');
    expect(resolveRelativePath('/Font.ufo', '../../c.fea')).toBeNull();
});
