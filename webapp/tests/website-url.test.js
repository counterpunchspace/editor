const { resolveWebsiteURL } = require('../js/website-url.ts');

describe('resolveWebsiteURL', () => {
    it('uses localhost only for genuine local development hosts', () => {
        expect(resolveWebsiteURL('localhost')).toBe('https://localhost:8788');
        expect(resolveWebsiteURL('127.0.0.1')).toBe('https://localhost:8788');
    });

    it('uses the website port of a worktree', () => {
        process.env.LOCAL_WEBSITE_PORT = '8798';
        try {
            jest.isolateModules(() => {
                const worktree = require('../js/website-url.ts');
                expect(worktree.resolveWebsiteURL('localhost')).toBe(
                    'https://localhost:8798'
                );
            });
        } finally {
            delete process.env.LOCAL_WEBSITE_PORT;
        }
    });

    it('maps the preview editor host to the preview website', () => {
        expect(resolveWebsiteURL('preview.editor.counterpunch.space')).toBe(
            'https://preview.counterpunch.space'
        );
    });

    it('maps the staging editor host to the staging website', () => {
        expect(resolveWebsiteURL('staging.editor.counterpunch.space')).toBe(
            'https://staging.counterpunch.space'
        );
    });

    it('maps the production editor host to the production website', () => {
        expect(resolveWebsiteURL('editor.counterpunch.space')).toBe(
            'https://counterpunch.space'
        );
    });
});
