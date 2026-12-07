jest.mock('../js/glyph-tile-renderer-fast', () => ({
    fastGlyphTileRenderer: {
        renderToCanvas: jest.fn()
    }
}));

describe('FindGlyphDialog', () => {
    let clearFindGlyphSearchMemory;

    beforeEach(() => {
        jest.resetModules();
        global.requestAnimationFrame = (callback) => setTimeout(callback, 0);

        document.body.innerHTML = `
            <div id="find-glyph-modal" style="display: none">
                <h3 id="find-glyph-modal-title">Find Glyph</h3>
                <button id="find-glyph-modal-close-btn"></button>
                <div id="find-glyph-modal-content"></div>
            </div>
        `;
        window.currentFontModel = {
            glyphs: [
                { name: 'copyright', codepoints: [0xa9] },
                { name: 'odot', codepoints: [0x2299] },
                { name: 'A', codepoints: [0x41] },
                { name: 'acutecomb', codepoints: [0x301] },
                { name: 'acute' },
                { name: 'O', codepoints: [0x4f] },
                { name: 'o', codepoints: [0x6f] },
                { name: 'adieresis', codepoints: [0xe4] },
                { name: 'oe', codepoints: [0x153] },
                { name: 'B', codepoints: [0x42] }
            ]
        };
        window.fontCompilation = {
            sendMessage: jest.fn().mockResolvedValue({
                outlinesJson: JSON.stringify([])
            })
        };

        ({ clearFindGlyphSearchMemory } = require('../js/find-glyph-dialog'));
        clearFindGlyphSearchMemory();
        Object.defineProperty(
            document.querySelector('.find-glyph-list'),
            'clientHeight',
            {
                configurable: true,
                get: () => 2000
            }
        );
    });

    afterEach(() => {
        delete window.currentFontModel;
        delete window.fontCompilation;
    });

    test('lists glyphs in font order and selects the first by default', () => {
        window.findGlyphDialog.open({ searchMemoryKey: 'find-glyphs' });

        expect(document.getElementById('find-glyph-modal').style.display).toBe(
            'flex'
        );
        expect(
            Array.from(document.querySelectorAll('.find-glyph-name')).map(
                (element) => element.textContent
            )
        ).toEqual([
            'copyright',
            'odot',
            'A',
            'acutecomb',
            'acute',
            'O',
            'o',
            'adieresis',
            'oe',
            'B'
        ]);
        expect(
            document
                .querySelector('[data-glyph-name="copyright"]')
                .getAttribute('aria-selected')
        ).toBe('true');
        expect(document.querySelector('.find-glyph-unicode').textContent).toBe(
            'U+00A9'
        );
    });

    test('filters using the overview search semantics', () => {
        window.findGlyphDialog.open({ searchMemoryKey: 'find-glyphs' });
        const search = document.querySelector('.find-glyph-search-input');
        search.value = 'acute comb';
        search.dispatchEvent(new Event('input', { bubbles: true }));

        expect(
            Array.from(document.querySelectorAll('.find-glyph-name')).map(
                (element) => element.textContent
            )
        ).toEqual(['acutecomb']);
        expect(
            document
                .querySelector('[data-glyph-name="acutecomb"]')
                .getAttribute('aria-selected')
        ).toBe('true');
    });

    test('ranks search matches by relevance and supports Unicode queries', () => {
        window.findGlyphDialog.open({ searchMemoryKey: 'find-glyphs' });
        const search = document.querySelector('.find-glyph-search-input');

        expect(search.placeholder).toBe(
            'Search glyph names, characters, or hex Unicodes.'
        );

        search.value = 'o';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        expect(
            Array.from(document.querySelectorAll('.find-glyph-name')).map(
                (element) => element.textContent
            )
        ).toEqual(['o', 'oe', 'odot', 'copyright', 'acutecomb', 'O']);
        expect(
            document
                .querySelector('[data-glyph-name="o"]')
                .getAttribute('aria-selected')
        ).toBe('true');

        search.value = 'O';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        expect(
            Array.from(document.querySelectorAll('.find-glyph-name')).map(
                (element) => element.textContent
            )
        ).toEqual(['O', 'o', 'oe', 'odot', 'copyright', 'acutecomb']);

        search.value = 'ä';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        expect(
            Array.from(document.querySelectorAll('.find-glyph-name')).map(
                (element) => element.textContent
            )
        ).toEqual(['adieresis']);

        search.value = '00E4';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        expect(
            Array.from(document.querySelectorAll('.find-glyph-name')).map(
                (element) => element.textContent
            )
        ).toEqual(['adieresis']);
    });

    test('confirms one glyph when configured for single selection', () => {
        const onConfirm = jest.fn();
        window.findGlyphDialog.open({
            selectionMode: 'single',
            onConfirm
        });
        const rows = document.querySelectorAll('.find-glyph-row');
        rows[0].click();
        rows[2].click();
        document.querySelector('.find-glyph-actions button:last-child').click();

        expect(onConfirm).toHaveBeenCalledWith(['A']);
    });

    test('uses configured labels and reveals a preselected glyph', () => {
        window.currentFontModel.glyphs = Array.from(
            { length: 40 },
            (_, index) => ({ name: `glyph${index}` })
        );
        const modal = document.getElementById('find-glyph-modal');
        const list = document.querySelector('.find-glyph-list');
        let scrollTop = 0;
        Object.defineProperty(list, 'scrollTop', {
            configurable: true,
            get: () => scrollTop,
            set: (value) => {
                scrollTop = modal.style.display === 'flex' ? value : 0;
            }
        });

        window.findGlyphDialog.open({
            selectionMode: 'single',
            selectedGlyphNames: ['glyph32'],
            title: 'Replace Component',
            cancelLabel: 'Keep Current',
            confirmLabel: 'Replace'
        });

        expect(
            document.getElementById('find-glyph-modal-title').textContent
        ).toBe('Replace Component');
        expect(
            document.querySelector('.find-glyph-actions button:first-child')
                .textContent
        ).toBe('Keep Current');
        expect(
            document.querySelector('.find-glyph-actions button:last-child')
                .textContent
        ).toBe('Replace');
        expect(
            document
                .querySelector('[data-glyph-name="glyph32"]')
                .getAttribute('aria-selected')
        ).toBe('true');
        expect(document.querySelector('.find-glyph-search-input').value).toBe(
            ''
        );
        expect(document.querySelector('.find-glyph-list').scrollTop).toBe(
            (32 - 2) * 68
        );
    });

    test('confirms several glyphs in font order for multiple selection', () => {
        const onConfirm = jest.fn();
        window.findGlyphDialog.open({
            selectionMode: 'multiple',
            onConfirm
        });
        const rows = document.querySelectorAll('.find-glyph-row');
        rows[9].dispatchEvent(
            new MouseEvent('click', { bubbles: true, metaKey: true })
        );
        rows[2].dispatchEvent(
            new MouseEvent('click', { bubbles: true, metaKey: true })
        );
        document.querySelector('.find-glyph-actions button:last-child').click();

        expect(onConfirm).toHaveBeenCalledWith(['copyright', 'A', 'B']);
    });

    test('double-click confirms the glyph with the default action', () => {
        const onConfirm = jest.fn();
        window.findGlyphDialog.open({
            selectionMode: 'multiple',
            onConfirm
        });
        const rows = document.querySelectorAll('.find-glyph-row');
        rows[3].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

        expect(onConfirm).toHaveBeenCalledWith(['acutecomb']);
        expect(document.getElementById('find-glyph-modal').style.display).toBe(
            'none'
        );
    });

    test('multi-select confirm stays in font order after ranked search', () => {
        const onConfirm = jest.fn();
        window.findGlyphDialog.open({
            selectionMode: 'multiple',
            onConfirm
        });
        const search = document.querySelector('.find-glyph-search-input');
        search.value = 'o';
        search.dispatchEvent(new Event('input', { bubbles: true }));

        const rankedNames = Array.from(
            document.querySelectorAll('.find-glyph-name')
        ).map((element) => element.textContent);
        expect(rankedNames).toEqual([
            'o',
            'oe',
            'odot',
            'copyright',
            'acutecomb',
            'O'
        ]);

        document
            .querySelector('[data-glyph-name="oe"]')
            .dispatchEvent(
                new MouseEvent('click', { bubbles: true, metaKey: true })
            );
        document.querySelector('.find-glyph-actions button:last-child').click();

        expect(onConfirm).toHaveBeenCalledWith(['o', 'oe']);
    });

    test('uses cmd-click toggle and shift-click range in multiple mode', () => {
        const onConfirm = jest.fn();
        window.findGlyphDialog.open({
            selectionMode: 'multiple',
            onConfirm
        });

        document
            .querySelector('[data-glyph-name="odot"]')
            .dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(
            document
                .querySelector('[data-glyph-name="copyright"]')
                .getAttribute('aria-selected')
        ).toBe('false');
        expect(
            document
                .querySelector('[data-glyph-name="odot"]')
                .getAttribute('aria-selected')
        ).toBe('true');

        document
            .querySelector('[data-glyph-name="acute"]')
            .dispatchEvent(
                new MouseEvent('click', { bubbles: true, shiftKey: true })
            );
        expect(
            Array.from(
                document.querySelectorAll(
                    '.find-glyph-row[aria-selected="true"]'
                )
            ).map((row) => row.getAttribute('data-glyph-name'))
        ).toEqual(['odot', 'A', 'acutecomb', 'acute']);

        document
            .querySelector('[data-glyph-name="B"]')
            .dispatchEvent(
                new MouseEvent('click', { bubbles: true, metaKey: true })
            );
        document.querySelector('.find-glyph-actions button:last-child').click();

        expect(onConfirm).toHaveBeenCalledWith([
            'odot',
            'A',
            'acutecomb',
            'acute',
            'B'
        ]);
    });

    test('arrow keys leave multi-selection from the top or bottom edge', () => {
        window.findGlyphDialog.open({
            selectionMode: 'multiple'
        });

        document
            .querySelector('[data-glyph-name="A"]')
            .dispatchEvent(new MouseEvent('click', { bubbles: true }));
        document
            .querySelector('[data-glyph-name="acute"]')
            .dispatchEvent(
                new MouseEvent('click', { bubbles: true, shiftKey: true })
            );

        document.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'ArrowDown',
                bubbles: true,
                cancelable: true
            })
        );
        expect(
            Array.from(
                document.querySelectorAll(
                    '.find-glyph-row[aria-selected="true"]'
                )
            ).map((row) => row.getAttribute('data-glyph-name'))
        ).toEqual(['O']);

        document
            .querySelector('[data-glyph-name="A"]')
            .dispatchEvent(new MouseEvent('click', { bubbles: true }));
        document
            .querySelector('[data-glyph-name="acute"]')
            .dispatchEvent(
                new MouseEvent('click', { bubbles: true, shiftKey: true })
            );

        document.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'ArrowUp',
                bubbles: true,
                cancelable: true
            })
        );
        expect(
            Array.from(
                document.querySelectorAll(
                    '.find-glyph-row[aria-selected="true"]'
                )
            ).map((row) => row.getAttribute('data-glyph-name'))
        ).toEqual(['odot']);

        document
            .querySelector('[data-glyph-name="A"]')
            .dispatchEvent(new MouseEvent('click', { bubbles: true }));
        document
            .querySelector('[data-glyph-name="acute"]')
            .dispatchEvent(
                new MouseEvent('click', { bubbles: true, shiftKey: true })
            );

        document.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'ArrowDown',
                shiftKey: true,
                bubbles: true,
                cancelable: true
            })
        );
        expect(
            Array.from(
                document.querySelectorAll(
                    '.find-glyph-row[aria-selected="true"]'
                )
            ).map((row) => row.getAttribute('data-glyph-name'))
        ).toEqual(['acute', 'O']);
    });

    test('moves selection with arrow keys and confirms with Enter', () => {
        const onConfirm = jest.fn();
        window.findGlyphDialog.open({
            selectionMode: 'single',
            onConfirm
        });

        expect(
            document
                .querySelector('[data-glyph-name="copyright"]')
                .getAttribute('aria-selected')
        ).toBe('true');

        const arrowDown = new KeyboardEvent('keydown', {
            key: 'ArrowDown',
            bubbles: true,
            cancelable: true
        });
        document.dispatchEvent(arrowDown);
        expect(arrowDown.defaultPrevented).toBe(true);
        expect(
            document
                .querySelector('[data-glyph-name="odot"]')
                .getAttribute('aria-selected')
        ).toBe('true');

        const enter = new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true
        });
        document.dispatchEvent(enter);
        expect(enter.defaultPrevented).toBe(true);
        expect(onConfirm).toHaveBeenCalledWith(['odot']);
        expect(document.getElementById('find-glyph-modal').style.display).toBe(
            'none'
        );
    });

    test('remembers search per invocation type when no glyph was preselected', () => {
        window.findGlyphDialog.open({
            searchMemoryKey: 'find-glyphs'
        });
        const search = document.querySelector('.find-glyph-search-input');
        search.value = 'o';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        window.findGlyphDialog.close();

        window.findGlyphDialog.open({
            title: 'Add Component',
            searchMemoryKey: 'add-component'
        });
        expect(document.querySelector('.find-glyph-search-input').value).toBe(
            ''
        );
        const addSearch = document.querySelector('.find-glyph-search-input');
        addSearch.value = 'acute';
        addSearch.dispatchEvent(new Event('input', { bubbles: true }));
        window.findGlyphDialog.close();

        jest.useFakeTimers();
        const restoredSearch = document.querySelector(
            '.find-glyph-search-input'
        );
        const select = jest.spyOn(restoredSearch, 'select');
        window.findGlyphDialog.open({
            searchMemoryKey: 'find-glyphs'
        });
        expect(restoredSearch.value).toBe('o');
        jest.runAllTimers();
        expect(select).toHaveBeenCalled();
        jest.useRealTimers();
        expect(
            document
                .querySelector('[data-glyph-name="o"]')
                .getAttribute('aria-selected')
        ).toBe('true');

        window.findGlyphDialog.open({
            title: 'Add Component',
            searchMemoryKey: 'add-component'
        });
        expect(document.querySelector('.find-glyph-search-input').value).toBe(
            'acute'
        );

        window.findGlyphDialog.open({
            selectedGlyphNames: ['B'],
            searchMemoryKey: 'find-glyphs'
        });
        expect(document.querySelector('.find-glyph-search-input').value).toBe(
            ''
        );
        expect(
            document
                .querySelector('[data-glyph-name="B"]')
                .getAttribute('aria-selected')
        ).toBe('true');
    });

    test('remembers selected glyphs for the same search term and dialog type', () => {
        window.findGlyphDialog.open({
            searchMemoryKey: 'find-glyphs'
        });
        const search = document.querySelector('.find-glyph-search-input');
        search.value = 'o';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-glyph-name="copyright"]').click();
        window.findGlyphDialog.close();

        window.findGlyphDialog.open({
            searchMemoryKey: 'find-glyphs'
        });
        expect(document.querySelector('.find-glyph-search-input').value).toBe(
            'o'
        );
        expect(
            document
                .querySelector('[data-glyph-name="copyright"]')
                .getAttribute('aria-selected')
        ).toBe('true');
        // copyright is 4th match for "o" (index 3) → two rows above → scroll by 1 row
        expect(document.querySelector('.find-glyph-list').scrollTop).toBe(68);

        window.findGlyphDialog.open({
            title: 'Add Component',
            searchMemoryKey: 'add-component'
        });
        const addSearch = document.querySelector('.find-glyph-search-input');
        addSearch.value = 'o';
        addSearch.dispatchEvent(new Event('input', { bubbles: true }));
        expect(
            document
                .querySelector('[data-glyph-name="o"]')
                .getAttribute('aria-selected')
        ).toBe('true');
    });

    test('cancels on Escape before lower-priority keyboard handlers', () => {
        const lowerPriorityHandler = jest.fn();
        document.addEventListener('keydown', lowerPriorityHandler);
        window.findGlyphDialog.open();

        const escape = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true
        });
        document.dispatchEvent(escape);
        document.removeEventListener('keydown', lowerPriorityHandler);

        expect(escape.defaultPrevented).toBe(true);
        expect(lowerPriorityHandler).not.toHaveBeenCalled();
        expect(document.getElementById('find-glyph-modal').style.display).toBe(
            'none'
        );
    });

    test('uses the Agent Sign In button style for dialog actions', () => {
        window.findGlyphDialog.open({ searchMemoryKey: 'find-glyphs' });

        expect(
            Array.from(
                document.querySelectorAll('.find-glyph-actions button')
            ).every((button) => button.classList.contains('dialog-button'))
        ).toBe(true);
    });

    test('mounts only the visible window of a long glyph list', () => {
        window.currentFontModel.glyphs = Array.from(
            { length: 40 },
            (_, index) => ({
                name: `glyph${index}`
            })
        );
        window.findGlyphDialog.open({ searchMemoryKey: 'find-glyphs' });

        expect(
            document.querySelectorAll('.find-glyph-row').length
        ).toBeLessThan(40);
    });

    test('lists and searches non-resident glyphs from sparse glyphCatalog', () => {
        const previousFontManager = window.fontManager;
        window.currentFontModel = {
            glyphs: [{ name: 'a', codepoints: [0x61] }]
        };
        window.fontManager = {
            currentFont: {
                babelfontData: {
                    glyphOrder: ['a', 'uni4E00', 'gone'],
                    glyphCatalog: {
                        g1: {
                            glyphId: 'g1',
                            name: 'a',
                            codepoints: [0x61]
                        },
                        g2: {
                            glyphId: 'g2',
                            name: 'uni4E00',
                            codepoints: [0x4e00]
                        },
                        g3: {
                            glyphId: 'g3',
                            name: 'gone',
                            codepoints: [0x4e01],
                            deleted: true
                        }
                    }
                }
            }
        };

        try {
            const onConfirm = jest.fn();
            window.findGlyphDialog.open({
                selectionMode: 'single',
                onConfirm
            });

            const search = document.querySelector('.find-glyph-search-input');
            search.value = '4E00';
            search.dispatchEvent(new Event('input', { bubbles: true }));

            const rows = Array.from(
                document.querySelectorAll('.find-glyph-row')
            ).map((row) => row.dataset.glyphName);
            expect(rows).toEqual(['uni4E00']);

            document.querySelector('[data-glyph-name="uni4E00"]').click();
            document
                .querySelector('.find-glyph-actions .dialog-button-primary')
                .click();
            expect(onConfirm).toHaveBeenCalledWith(['uni4E00']);

            window.findGlyphDialog.open({ selectionMode: 'single' });
            const allRows = Array.from(
                document.querySelectorAll('.find-glyph-row')
            ).map((row) => row.dataset.glyphName);
            expect(allRows).toContain('uni4E00');
            expect(allRows).not.toContain('gone');
        } finally {
            if (previousFontManager === undefined) {
                delete window.fontManager;
            } else {
                window.fontManager = previousFontManager;
            }
        }
    });
});
