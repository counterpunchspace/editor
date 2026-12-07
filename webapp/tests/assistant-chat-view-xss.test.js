jest.mock('tippy.js', () => ({
    __esModule: true,
    default: jest.fn(() => ({
        destroy: jest.fn(),
        setContent: jest.fn()
    }))
}));

const { AssistantChatView } = require('../js/assistant/chat-view.ts');
const {
    rewriteHtmlAnchorsForDocs,
    setHandbookManifestForTests
} = require('../js/link-navigation.ts');

function loadMarked() {
    const markedMod = require('marked');
    return markedMod.marked || markedMod;
}

function createFakeSession() {
    const listeners = new Map();
    return {
        profile: {
            name: 'Assistant',
            placeholder: 'Ask…',
            editDisabledHint: 'Enable edits',
            emptyHeading: 'Ask anything',
            emptyBody: 'Body',
            prompts: []
        },
        target: null,
        transcript: [],
        status: null,
        busy: false,
        editPermissions: () => ({ documentEdits: false }),
        on(event, listener) {
            let set = listeners.get(event);
            if (!set) {
                set = new Set();
                listeners.set(event, set);
            }
            set.add(listener);
            return () => set.delete(listener);
        },
        emit(event, payload) {
            for (const listener of listeners.get(event) || []) {
                listener(payload);
            }
        }
    };
}

describe('AP-1: AssistantChatView markdown sanitization and inert docs link rewrite', () => {
    let originalMarked;

    beforeEach(() => {
        originalMarked = global.marked;
        global.marked = loadMarked();
        document.body.innerHTML = '';
        setHandbookManifestForTests([
            {
                id: 'editor',
                title: 'Editor',
                kind: 'section',
                children: [
                    {
                        id: 'editor/outline-drawing',
                        title: 'Outline drawing',
                        kind: 'page',
                        path: 'editor/02-outline-drawing.md'
                    }
                ]
            }
        ]);
    });

    afterEach(() => {
        global.marked = originalMarked;
        document.body.innerHTML = '';
    });

    function renderAssistantMarkdown(markdown) {
        const root = document.createElement('div');
        document.body.appendChild(root);
        const session = createFakeSession();
        const view = new AssistantChatView(root, session);
        const item = { kind: 'text', text: markdown, usage: null };
        const entry = {
            kind: 'assistant',
            items: [item],
            timeLabel: '12:00',
            usage: null,
            done: true
        };
        session.transcript.push(entry);
        session.emit('entry-added', { entry });
        view.dispose();
        return root;
    }

    test('strips raw HTML tags, event handlers, and dangerous link schemes from assistant markdown', () => {
        const malicious = [
            'Hello <img src=x onerror="window.__xss=1"> world',
            '<svg onload="window.__xss=2"><script>window.__xss=3</script></svg>',
            '<iframe src="javascript:alert(1)"></iframe>',
            '<style>body { display: none; }</style>',
            '<div onmouseover="window.__xss=4">safe text</div>',
            '[Click JS](javascript:alert(1))',
            '[Click Upper](JAVASCRIPT:alert(2))',
            '[Click Data](data:text/html,<script>alert(3)</script>)',
            '[Click VB](vbscript:msgbox(1))'
        ].join('\n\n');

        const root = renderAssistantMarkdown(malicious);
        const content = root.querySelector('.assistant-round-text');
        expect(content).not.toBeNull();

        expect(
            content.querySelector(
                'img, svg, script, iframe, style, object, embed'
            )
        ).toBeNull();

        for (const el of content.querySelectorAll('*')) {
            for (const attr of Array.from(el.attributes)) {
                expect(attr.name.toLowerCase()).not.toMatch(/^on/);
                if (attr.name.toLowerCase() === 'href') {
                    expect(attr.value.trim().toLowerCase()).not.toMatch(
                        /^(javascript|data|vbscript):/
                    );
                }
            }
        }
        expect(content.textContent).toContain('safe text');
        expect(content.textContent).toContain('Click JS');
    });

    test('preserves legitimate markdown formatting, safe links, and docs:// rewrites', () => {
        const markdown = [
            '## Heading',
            'Use **bold**, *italic*, and `glyph.drawings`.',
            '- [Counterpunch](https://counterpunch.space)',
            '- [Outline guide](editor/02-outline-drawing.md)',
            '- [Direct docs](docs://editor/outline-drawing#nodes)'
        ].join('\n\n');

        const root = renderAssistantMarkdown(markdown);
        const content = root.querySelector('.assistant-round-text');
        expect(content.querySelector('h2')?.textContent).toBe('Heading');
        expect(content.querySelector('strong')?.textContent).toBe('bold');
        expect(content.querySelector('em')?.textContent).toBe('italic');
        expect(content.querySelector('code')?.textContent).toBe(
            'glyph.drawings'
        );

        const hrefs = Array.from(content.querySelectorAll('a')).map((a) =>
            a.getAttribute('href')
        );
        expect(hrefs).toEqual([
            'https://counterpunch.space',
            'docs://editor/outline-drawing',
            'docs://editor/outline-drawing#nodes'
        ]);
    });

    test('rewriteHtmlAnchorsForDocs parses HTML in an inert DOMParser document, not an active div', () => {
        const createElementSpy = jest.spyOn(document, 'createElement');
        try {
            const rewritten = rewriteHtmlAnchorsForDocs(
                '<p><a href="editor/02-outline-drawing.md">Outline</a><img src="x" onerror="window.__xss=9"></p>'
            );
            expect(rewritten).toContain('href="docs://editor/outline-drawing"');
            expect(createElementSpy).not.toHaveBeenCalledWith('div');
        } finally {
            createElementSpy.mockRestore();
        }
    });
});
