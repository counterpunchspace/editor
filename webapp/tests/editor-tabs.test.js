const {
    COUNTERPUNCH_TABS_FORMAT_KEY,
    COUNTERPUNCH_TABS_SCHEMA_VERSION,
    GLYPHS_DISPLAY_STRINGS_KEY,
    GLYPHS_USER_DATA_KEY,
    UFO_LIB_KEY,
    EditorTabsController,
    formatTabPreviewLabel,
    parseCounterpunchTabsDocument,
    readTabsFromFontFormatSpecific,
    serializeCounterpunchTabsDocument,
    toGlyphsDisplayStrings
} = require('../js/glyph-canvas/editor-tabs');

function containsNullOrBoolean(value) {
    if (value === null || typeof value === 'boolean') return true;
    if (Array.isArray(value)) return value.some(containsNullOrBoolean);
    if (typeof value === 'object' && value !== null) {
        return Object.values(value).some(containsNullOrBoolean);
    }
    return false;
}

describe('editor-tabs versioned data format', () => {
    test('serializes v1 tabs with no null or boolean values (plist-safe)', () => {
        const doc = parseCounterpunchTabsDocument({
            version: 1,
            activeTabId: 'tab-2',
            tabs: [
                {
                    id: 'tab-1',
                    text: 'Hello\r\nworld',
                    cursorPosition: 5,
                    layout: {
                        lineHeightPercent: 125,
                        textAlign: 'center',
                        paragraphWidth: 3600,
                        paragraphOriginX: 120,
                        viewport: {
                            scale: 0.2,
                            panX: 80,
                            panY: 160,
                            centerX: 1800,
                            centerY: -200,
                            pointSize: 36
                        },
                        previewSplit: {
                            ratios: [0.5, 0.3, 0.2],
                            panels: [{ pointSize: 18 }, { pointSize: 10 }]
                        }
                    }
                },
                {
                    id: 'tab-2',
                    text: '/A /B',
                    layout: {
                        lineHeightPercent: 100,
                        textAlign: 'left'
                    }
                }
            ]
        });

        expect(doc).not.toBeNull();
        expect(doc.version).toBe(COUNTERPUNCH_TABS_SCHEMA_VERSION);
        expect(doc.activeTabId).toBe('tab-2');
        expect(doc.tabs[0].text).toBe('Hello\nworld');
        expect(doc.tabs[0].layout.paragraphWidth).toBe(3600);
        expect(doc.tabs[0].layout.previewSplit.panels).toEqual([
            { pointSize: 18 },
            { pointSize: 10 }
        ]);

        const serialized = serializeCounterpunchTabsDocument(doc);
        expect(containsNullOrBoolean(serialized)).toBe(false);
        expect(toGlyphsDisplayStrings(serialized)).toEqual([
            'Hello\nworld',
            '/A /B'
        ]);

        // Also parses from a JSON string (forward/external storage compatibility)
        const reparsed = parseCounterpunchTabsDocument(
            JSON.stringify(serialized)
        );
        expect(reparsed).toEqual(serialized);
    });

    test('reads tabs from Glyphs DisplayStrings, Glyphs userData, and UFO lib', () => {
        const fromGlyphs = readTabsFromFontFormatSpecific({
            [GLYPHS_DISPLAY_STRINGS_KEY]: ['Alpha', 'Beta\nGamma']
        });
        expect(fromGlyphs.source).toBe('glyphs');
        expect(fromGlyphs.doc.tabs.map((t) => t.text)).toEqual([
            'Alpha',
            'Beta\nGamma'
        ]);

        const storedDoc = {
            version: 1,
            activeTabId: 'tab-2',
            tabs: [
                {
                    id: 'tab-1',
                    text: 'First',
                    layout: {
                        lineHeightPercent: 140,
                        textAlign: 'right',
                        paragraphWidth: 4000
                    }
                },
                {
                    id: 'tab-2',
                    text: 'Second',
                    layout: { lineHeightPercent: 110, textAlign: 'left' }
                }
            ]
        };

        const fromUserData = readTabsFromFontFormatSpecific({
            [GLYPHS_USER_DATA_KEY]: {
                [COUNTERPUNCH_TABS_FORMAT_KEY]: storedDoc
            },
            [GLYPHS_DISPLAY_STRINGS_KEY]: ['First', 'Second']
        });
        expect(fromUserData.source).toBe('counterpunch');
        expect(fromUserData.doc.activeTabId).toBe('tab-2');
        expect(fromUserData.doc.tabs[0].layout.paragraphWidth).toBe(4000);

        const fromUfoLib = readTabsFromFontFormatSpecific({
            [UFO_LIB_KEY]: {
                [COUNTERPUNCH_TABS_FORMAT_KEY]: storedDoc
            }
        });
        expect(fromUfoLib.source).toBe('counterpunch');
        expect(fromUfoLib.doc.tabs[0].layout.lineHeightPercent).toBe(140);
    });

    test('reconciles external Glyphs DisplayStrings edits while keeping rich Counterpunch settings', () => {
        const formatSpecific = {
            [COUNTERPUNCH_TABS_FORMAT_KEY]: {
                version: 1,
                activeTabId: 'tab-1',
                tabs: [
                    {
                        id: 'tab-1',
                        text: 'KeepMe',
                        layout: {
                            lineHeightPercent: 135,
                            textAlign: 'center',
                            paragraphWidth: 5000
                        }
                    },
                    {
                        id: 'tab-2',
                        text: 'DeletedInGlyphs',
                        layout: { lineHeightPercent: 100, textAlign: 'left' }
                    }
                ]
            },
            [GLYPHS_DISPLAY_STRINGS_KEY]: ['KeepMe', 'AddedInGlyphs']
        };

        const loaded = readTabsFromFontFormatSpecific(formatSpecific);
        expect(loaded.source).toBe('counterpunch');
        expect(loaded.doc.tabs).toHaveLength(2);
        expect(loaded.doc.tabs[0].text).toBe('KeepMe');
        expect(loaded.doc.tabs[0].layout.paragraphWidth).toBe(5000);
        expect(loaded.doc.tabs[0].layout.lineHeightPercent).toBe(135);
        expect(loaded.doc.tabs[1].text).toBe('AddedInGlyphs');
    });

    test('formatTabPreviewLabel collapses newlines and truncates long text', () => {
        expect(formatTabPreviewLabel('')).toBe('Empty tab');
        expect(formatTabPreviewLabel('   \n  ')).toBe('Empty tab');
        expect(formatTabPreviewLabel('Hello\nWorld', 20)).toBe('Hello ↵ World');
        expect(
            formatTabPreviewLabel(
                'Milner’s Kindergarten is the informal name',
                18
            )
        ).toBe('Milner’s Kinderga…');
    });
});

describe('EditorTabsController', () => {
    function createMockHost() {
        let previewState = null;
        const textRunEditor = {
            textBuffer: 'Initial',
            cursorPosition: 0,
            lineHeightPercent: 100,
            textAlign: 'left',
            paragraphWidth: null,
            paragraphOriginX: 0,
            setTextBuffer: jest.fn((t) => {
                textRunEditor.textBuffer = t;
            }),
            setLineHeightPercent: jest.fn((v) => {
                textRunEditor.lineHeightPercent = v;
            }),
            setTextAlign: jest.fn((v) => {
                textRunEditor.textAlign = v;
            }),
            setParagraphColumn: jest.fn((w, x) => {
                textRunEditor.paragraphWidth = w;
                textRunEditor.paragraphOriginX = x;
            }),
            clearSelection: jest.fn(),
            updateCursorVisualPosition: jest.fn(),
            shapeText: jest.fn(),
            relayoutLines: jest.fn()
        };
        const viewportManager = {
            scale: 0.25,
            panX: 100,
            panY: 200
        };
        const previewSplit = {
            exportState: jest.fn(() => previewState),
            applyState: jest.fn((next) => {
                previewState = next;
            })
        };
        const host = {
            textRunEditor,
            viewportManager,
            previewSplit,
            outlineEditor: { active: false },
            canvas: null,
            getCanvasContentFrame: () => ({
                left: 0,
                top: 0,
                right: 800,
                bottom: 600,
                width: 800,
                height: 600
            }),
            exitGlyphEditMode: jest.fn(),
            applyInitialViewportFit: jest.fn(),
            render: jest.fn()
        };
        return {
            host,
            textRunEditor,
            viewportManager,
            previewSplit,
            setPreviewState: (s) => {
                previewState = s;
            },
            getPreviewState: () => previewState
        };
    }

    beforeEach(() => {
        window.currentFontModel = { upm: 1000 };
        window.patchSyncEngine = {
            syncEditorTabsFormatSpecific: jest.fn()
        };
    });

    afterEach(() => {
        delete window.patchSyncEngine;
    });

    test('a temporary tab is never saved and leads back to the text', () => {
        const { host } = createMockHost();
        const controller = new EditorTabsController(host);
        window.fontManager = { setFormatSpecific: jest.fn() };
        controller.loadFromFont({
            [GLYPHS_DISPLAY_STRINGS_KEY]: ['My text', 'Other']
        });
        controller.openTemporaryTab('Example');
        expect(host.textRunEditor.textBuffer).toBe('Example');
        expect(controller.getActiveTab().text).toBe('Example');
        controller.flushToFont({ markDirty: true });
        for (const [, value] of window.fontManager.setFormatSpecific.mock.calls)
            expect(JSON.stringify(value)).not.toContain('Example');

        // Choosing the tab it was opened from closes it.
        expect(controller.switchTab('tab-1')).toBe(true);
        expect(controller.hasTemporaryTab).toBe(false);
        expect(host.textRunEditor.textBuffer).toBe('My text');

        controller.openTemporaryTab('Example');
        expect(controller.closeTab('temporary')).toBe(true);
        expect(host.textRunEditor.textBuffer).toBe('My text');
        expect(controller.getTabs()).toHaveLength(2);
        delete window.fontManager;
    });

    test('a temporary tab can be kept', () => {
        const controller = new EditorTabsController(createMockHost().host);
        controller.loadFromFont({
            [GLYPHS_DISPLAY_STRINGS_KEY]: ['My text']
        });
        controller.openTemporaryTab('Example');
        controller.keepTemporaryTab();
        expect(controller.hasTemporaryTab).toBe(false);
        expect(controller.getTabs().map((tab) => tab.text)).toEqual([
            'My text',
            'Example'
        ]);
        expect(controller.getActiveTab().text).toBe('Example');
    });

    test('snapshots and restores text, paragraph width, viewport, line height, and preview splits across tab switches', () => {
        const {
            host,
            textRunEditor,
            viewportManager,
            setPreviewState,
            getPreviewState
        } = createMockHost();
        const controller = new EditorTabsController(host);
        controller.loadFromFont({}, { fallbackText: 'Tab One Text' });

        // Configure Tab 1
        textRunEditor.textBuffer = 'Tab One Text';
        textRunEditor.lineHeightPercent = 130;
        textRunEditor.textAlign = 'right';
        textRunEditor.paragraphWidth = 4200;
        textRunEditor.paragraphOriginX = 250;
        viewportManager.scale = 0.2;
        viewportManager.panX = 140;
        viewportManager.panY = 260;
        setPreviewState({ ratios: [0.6, 0.4], pointSizes: [16] });

        // Create Tab 2
        const tab2 = controller.createTab('Tab Two Text');
        expect(controller.getTabs()).toHaveLength(2);
        expect(controller.getActiveTab().id).toBe(tab2.id);
        expect(textRunEditor.textBuffer).toBe('Tab Two Text');
        expect(getPreviewState()).toBeNull();

        // Configure Tab 2 differently
        textRunEditor.lineHeightPercent = 95;
        textRunEditor.textAlign = 'center';
        textRunEditor.paragraphWidth = 2800;
        textRunEditor.paragraphOriginX = -100;
        viewportManager.scale = 0.5;
        viewportManager.panX = 300;
        viewportManager.panY = 400;
        setPreviewState({
            ratios: [0.5, 0.3, 0.2],
            pointSizes: [24, 10]
        });

        // Switch back to Tab 1 → restores all of Tab 1's settings
        const tab1Id = controller.getTabs()[0].id;
        expect(controller.switchTab(tab1Id)).toBe(true);
        expect(textRunEditor.textBuffer).toBe('Tab One Text');
        expect(textRunEditor.lineHeightPercent).toBe(130);
        expect(textRunEditor.textAlign).toBe('right');
        expect(textRunEditor.paragraphWidth).toBe(4200);
        expect(textRunEditor.paragraphOriginX).toBe(250);
        expect(viewportManager.scale).toBeCloseTo(0.2, 4);
        expect(getPreviewState()).toEqual({
            ratios: [0.6, 0.4],
            pointSizes: [16]
        });

        // Switch back to Tab 2 → restores all of Tab 2's settings
        expect(controller.switchTab(tab2.id)).toBe(true);
        expect(textRunEditor.textBuffer).toBe('Tab Two Text');
        expect(textRunEditor.lineHeightPercent).toBe(95);
        expect(textRunEditor.textAlign).toBe('center');
        expect(textRunEditor.paragraphWidth).toBe(2800);
        expect(textRunEditor.paragraphOriginX).toBe(-100);
        expect(viewportManager.scale).toBeCloseTo(0.5, 4);
        expect(getPreviewState()).toEqual({
            ratios: [0.5, 0.3, 0.2],
            pointSizes: [24, 10]
        });

        // Synced both com.counterpunch.tabs and DisplayStrings via patchSyncEngine
        expect(
            window.patchSyncEngine.syncEditorTabsFormatSpecific
        ).toHaveBeenCalled();
        const lastCall =
            window.patchSyncEngine.syncEditorTabsFormatSpecific.mock.calls.at(
                -1
            );
        expect(lastCall[0].version).toBe(1);
        expect(lastCall[1]).toEqual(['Tab One Text', 'Tab Two Text']);

        // Closing tabs keeps at least 1 tab
        expect(controller.closeTab(tab2.id)).toBe(true);
        expect(controller.getTabs()).toHaveLength(1);
        expect(controller.closeTab(tab1Id)).toBe(false);
    });

    test('CT-56/CT-57/CT-58/PM-96/PM-98/PM-104: read-only guard, retry on false, cloud passive skip, pendingMarkDirty OR, reconcile IDs, closeTab focusCanvas', () => {
        jest.useFakeTimers();
        const prevFontManager = window.fontManager;
        const prevCloudPlugin = window.cloudPlugin;
        try {
            // PM-98: reconcile never assigns duplicate IDs when later tabs keep existing IDs
            const reconciled = readTabsFromFontFormatSpecific({
                [COUNTERPUNCH_TABS_FORMAT_KEY]: {
                    version: 1,
                    activeTabId: 'tab-2',
                    tabs: [
                        { id: 'tab-1', text: 'Old', layout: {} },
                        { id: 'tab-2', text: 'KeepMe', layout: {} }
                    ]
                },
                [GLYPHS_DISPLAY_STRINGS_KEY]: ['NewOne', 'KeepMe']
            });
            const ids = reconciled.doc.tabs.map((t) => t.id);
            expect(new Set(ids).size).toBe(ids.length);

            const { host, textRunEditor } = createMockHost('Init');
            const canvasFocus = jest.fn();
            host.canvas = { focus: canvasFocus };
            const controller = new EditorTabsController(host);
            controller.loadFromFont(null, { fallbackText: 'Init' });

            // CT-56: read-only engine skips sync; throw never falls back to fontManager.setFormatSpecific
            const setFormatSpecific = jest.fn();
            window.fontManager = { setFormatSpecific };
            window.patchSyncEngine = {
                isReadOnly: () => true,
                syncEditorTabsFormatSpecific: jest.fn(() => true)
            };
            textRunEditor.textBuffer = 'Edited';
            expect(controller.flushToFont({ markDirty: true })).toBe(false);
            expect(
                window.patchSyncEngine.syncEditorTabsFormatSpecific
            ).not.toHaveBeenCalled();
            expect(setFormatSpecific).not.toHaveBeenCalled();

            window.patchSyncEngine = {
                isReadOnly: () => false,
                syncEditorTabsFormatSpecific: jest.fn(() => {
                    throw new Error('blocked');
                })
            };
            expect(controller.flushToFont({ markDirty: true })).toBe(false);
            expect(setFormatSpecific).not.toHaveBeenCalled();

            // CT-57: returning false from syncEditorTabsFormatSpecific does not advance signature and reschedules
            let allowSync = false;
            window.patchSyncEngine = {
                isReadOnly: () => false,
                syncEditorTabsFormatSpecific: jest.fn(() => allowSync)
            };
            expect(controller.flushToFont({ markDirty: true })).toBe(false);
            allowSync = true;
            jest.advanceTimersByTime(900);
            expect(
                window.patchSyncEngine.syncEditorTabsFormatSpecific
            ).toHaveBeenCalledTimes(2);

            // CT-58: passive (markDirty: false) writes are skipped on cloud-backed fonts
            window.fontManager = {
                currentFont: { isCloudBacked: () => true },
                setFormatSpecific
            };
            window.patchSyncEngine.syncEditorTabsFormatSpecific.mockClear();
            textRunEditor.textBuffer = 'CloudPassive';
            expect(controller.flushToFont({ markDirty: false })).toBe(false);
            expect(
                window.patchSyncEngine.syncEditorTabsFormatSpecific
            ).not.toHaveBeenCalled();
            expect(controller.flushToFont({ markDirty: true })).toBe(true);
            expect(
                window.patchSyncEngine.syncEditorTabsFormatSpecific
            ).toHaveBeenCalledTimes(1);

            // PM-96: pendingMarkDirty ORs dirty=true with subsequent passive viewport schedule
            window.fontManager = { setFormatSpecific };
            window.patchSyncEngine.syncEditorTabsFormatSpecific.mockClear();
            textRunEditor.textBuffer = 'DirtyThenPan';
            controller.scheduleSyncToFont({ markDirty: true });
            controller.scheduleSyncToFont({ markDirty: false });
            jest.advanceTimersByTime(900);
            expect(
                window.patchSyncEngine.syncEditorTabsFormatSpecific
            ).toHaveBeenCalledWith(expect.any(Object), expect.any(Array), {
                markDirty: true
            });

            // PM-104: closeTab(..., { focusCanvas: false }) does not steal focus from open menu
            const extra = controller.createTab('Extra');
            canvasFocus.mockClear();
            expect(controller.closeTab(extra.id, { focusCanvas: false })).toBe(
                true
            );
            expect(canvasFocus).not.toHaveBeenCalled();
        } finally {
            window.fontManager = prevFontManager;
            window.cloudPlugin = prevCloudPlugin;
            jest.useRealTimers();
        }
    });
});
