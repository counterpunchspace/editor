import { OPFSAdapter } from '../file-system-adapter';
import { FilesystemPlugin } from './filesystem-plugin';
import { Logger } from '../logger';
import { pluginRegistry } from './registry';
import { DiskPlugin } from './plugins/disk-plugin';
import { browserGitHubPrompts, GitHubPlugin } from './plugins/github-plugin';

export class MemoryPlugin extends FilesystemPlugin {
    constructor() {
        super(new OPFSAdapter('/user'));
    }
    getId(): string {
        return 'memory';
    }
    getName(): string {
        return 'Browser storage';
    }
    getIcon(): string {
        return '<span class="material-symbols-outlined">memory</span>';
    }
    getDefaultPath(): string {
        return '/';
    }
}

export { FilesystemPlugin, type CanAddGlyphsResult } from './filesystem-plugin';
export { pluginRegistry } from './registry';
export { DiskPlugin } from './plugins/disk-plugin';
export { GitHubPlugin } from './plugins/github-plugin';

const console = new Logger('FilesystemPlugins');

pluginRegistry.register(new MemoryPlugin());
pluginRegistry.register(new DiskPlugin());
pluginRegistry.register(new GitHubPlugin({ prompts: browserGitHubPrompts }));
pluginRegistry.setDefault('memory');

console.log(
    '[FilesystemPlugins] ✅ Plugin system initialized with',
    pluginRegistry.getIds().join(', ')
);
