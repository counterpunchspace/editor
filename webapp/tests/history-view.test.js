jest.mock('tippy.js', () => {
    const factory = jest.fn(() => ({ destroy: jest.fn() }));
    return {
        __esModule: true,
        default: factory
    };
});

const { createLogEntry, resetLogCounter } = require('../js/change-log');
const { resetUndoRedoContextStickyState } = require('../js/undo-redo-context');

describe('history view', () => {
    const originalPatchSyncEngine = window.patchSyncEngine;
    const originalGlyphCanvas = window.glyphCanvas;
    const originalFontInfoManager = window.fontInfoManager;
    const originalGetHistoryUndoContext = window.getHistoryUndoContext;
    const originalIsDevelopment = window.isDevelopment;
    const originalCurrentFontModel = window.currentFontModel;

    afterEach(() => {
        window.patchSyncEngine = originalPatchSyncEngine;
        window.glyphCanvas = originalGlyphCanvas;
        window.fontInfoManager = originalFontInfoManager;
        window.getHistoryUndoContext = originalGetHistoryUndoContext;
        window.isDevelopment = originalIsDevelopment;
        window.currentFontModel = originalCurrentFontModel;
        resetUndoRedoContextStickyState();
        document.body.innerHTML = '';
        jest.resetModules();
        jest.clearAllMocks();
        try {
            localStorage.removeItem('windowUi.main');
        } catch {
            // ignore
        }
    });

    function mountHistoryView({
        collaborationItems,
        changeLogEntries,
        glyphName = 'A',
        layerId: drawingId = 'layer-1',
        showUnreachable = false,
        focusedMainView = 'view-editor',
        fontModel = null
    }) {
        document.body.innerHTML = `
            <div class="view view-editor" id="view-editor"></div>
            <div class="view view-overview" id="view-overview"></div>
            <div class="view view-fontinfo" id="view-fontinfo"></div>
            <div class="view view-history" id="view-history">
                <div class="view-title-bar">
                    <div class="view-title-right">
                        <button
                            id="history-show-unreachable-toggle"
                            class="view-title-button history-show-unreachable-toggle"
                            aria-pressed="false"
                        >
                            <span class="material-symbols-outlined">visibility_off</span>
                        </button>
                    </div>
                </div>
                <div id="history-view-content"></div>
            </div>
        `;

        if (focusedMainView) {
            document.getElementById(focusedMainView)?.classList.add('focused');
        }

        if (showUnreachable) {
            localStorage.setItem(
                'windowUi.main',
                'v1;docs=-;rows=100,-;top=0,33,67;historyUnreachable=1'
            );
        }

        window.isDevelopment = jest.fn(() => false);
        window.currentFontModel = fontModel;
        window.patchSyncEngine = {
            onCollaborationLogUpdate: jest.fn((callback) => {
                callback(collaborationItems);
                return jest.fn();
            }),
            getChangeLog: jest.fn(() => changeLogEntries)
        };
        window.glyphCanvas = {
            outlineEditor: {
                active: true,
                selectedDrawingId: drawingId,
                parseGlyphStack: jest.fn(() => [{ glyphName }]),
                currentGlyphName: glyphName
            },
            getCurrentGlyphName: jest.fn(() => glyphName)
        };
        window.fontInfoManager = {
            getHistoryScopeTarget: jest.fn(() => null)
        };

        resetUndoRedoContextStickyState();
        jest.isolateModules(() => {
            require('../js/history-view.ts');
        });
    }

    function baseItem(overrides) {
        return {
            direction: 'local',
            transactionDurationMs: null,
            source: 'change-bridge',
            editSource: null,
            windowId: 'main-1',
            windowRoleLabel: 'main',
            targetHistoryItemId: null,
            historyTargetKey: null,
            historyTargetLabel: null,
            undoSurfaceAffinity: null,
            updateBase64Preview: 'AAAA',
            derivedForwardChanges: [],
            ...overrides
        };
    }

    test('a lost edit dims once its document breaks and it waits no more', async () => {
        resetLogCounter();
        const broken = [];
        jest.doMock('../js/yjs-update-integrity', () => ({
            ...jest.requireActual('../js/yjs-update-integrity'),
            onDocumentBroken: (listener) => broken.push(listener)
        }));
        const fields = {
            timestamp: 1000,
            historyItemId: 'history-1',
            historyAction: 'change',
            undoScope: 'layer'
        };
        mountHistoryView({
            collaborationItems: [
                baseItem({
                    ...fields,
                    id: 'message-1',
                    summary: 'Resize glyph',
                    label: 'Resize glyph',
                    originatingGlyphName: 'A',
                    originatingLayerId: 'layer-1',
                    updateByteLength: 32,
                    changedGlyphNames: ['A'],
                    changedLayerIds: ['layer-1'],
                    workerReplayTargets: [],
                    changes: [
                        { op: 'set', path: 'glyphs.A:layers.layer-1:width' }
                    ]
                })
            ],
            changeLogEntries: [
                {
                    ...createLogEntry({
                        ...fields,
                        windowId: 'main-1',
                        windowRoleLabel: 'main',
                        transactionLabel: 'Resize glyph',
                        transactionId: 1,
                        op: 'set',
                        path: 'glyphs.A:layers.layer-1:width',
                        oldValue: 600,
                        newValue: 700
                    }),
                    replayLimit: 'lost'
                }
            ],
            showUnreachable: true
        });
        jest.dontMock('../js/yjs-update-integrity');
        const isDim = () =>
            document
                .querySelector('.history-entry')
                .className.includes('history-entry-cmdz-unreachable');
        const frame = () =>
            new Promise((resolve) => requestAnimationFrame(resolve));
        let isAwaited = true;
        window.patchSyncEngine.awaitsHistoryItem = () => isAwaited;
        window.dispatchEvent(new Event('glyphChanged'));
        await frame();
        expect(isDim()).toBe(false);

        isAwaited = false;
        for (const listener of broken) listener('glyph:b', new Error());
        await frame();
        expect(isDim()).toBe(true);
    });

    test('renders reachable rows and collapses unreachable by default', () => {
        const tippy = require('tippy.js').default;
        resetLogCounter();

        const collaborationItems = [
            baseItem({
                id: 'message-1',
                timestamp: 1000,
                transactionDurationMs: 42.5,
                summary: 'Resize glyph',
                label: 'Resize glyph',
                editSource: 'mouse-drag-sidebearing',
                historyItemId: 'history-1',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1',
                updateByteLength: 32,
                changedGlyphNames: ['A'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.A:layers.layer-1:width' }],
                derivedForwardChanges: [
                    {
                        path: 'glyphs.A:layers.layer-1:width',
                        op: 'set',
                        oldValue: 600,
                        newValue: 700,
                        objectType: 'layer'
                    }
                ]
            }),
            baseItem({
                id: 'message-2',
                timestamp: 2000,
                summary: 'Undo',
                label: 'Undo',
                historyItemId: 'history-2',
                historyAction: 'undo',
                targetHistoryItemId: 'history-1',
                undoScope: 'layer',
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1',
                updateByteLength: 28,
                changedGlyphNames: ['A'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.A:layers.layer-1:width' }]
            })
        ];

        const changeLogEntries = [
            createLogEntry({
                timestamp: 1000,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-1',
                historyAction: 'change',
                transactionLabel: 'Resize glyph',
                transactionId: 1,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.A:layers.layer-1:width',
                oldValue: 600,
                newValue: 700
            })
        ];

        mountHistoryView({ collaborationItems, changeLogEntries });

        const rows = [
            ...document.querySelectorAll('.history-entry.history-entry-flat')
        ];
        expect(rows).toHaveLength(2);
        expect(document.body.textContent).toContain('Resize glyph');
        expect(document.body.textContent).toContain('Undo');
        expect(document.body.textContent).toContain('Drawing · A / layer-1');
        expect(document.body.textContent).toContain('edit');
        expect(document.body.textContent).toContain('undo');
        expect(document.body.textContent).not.toContain('42.5 ms');
        expect(document.querySelector('.history-hidden-run')).toBeFalsy();
        expect(
            document.querySelectorAll('[data-role="history-info-button"]')
        ).toHaveLength(2);
        expect(tippy).toHaveBeenCalled();
        expect(window.getHistoryUndoContext()).toEqual({
            scope: 'layer',
            glyphName: 'A',
            layerId: 'layer-1',
            historyTargetKey: null
        });
    });

    test('keeps undone layer edits and their undo rows bright for redo', () => {
        resetLogCounter();

        const collaborationItems = [
            baseItem({
                id: 'message-1',
                timestamp: 1000,
                summary: 'Resize glyph',
                label: 'Resize glyph',
                historyItemId: 'history-1',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1',
                updateByteLength: 32,
                changedGlyphNames: ['A'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.A:layers.layer-1:width' }]
            }),
            baseItem({
                id: 'message-2',
                timestamp: 2000,
                summary: 'Undo',
                label: 'Undo',
                historyItemId: 'history-undo-1',
                historyAction: 'undo',
                targetHistoryItemId: 'history-1',
                undoScope: 'layer',
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1',
                updateByteLength: 28,
                changedGlyphNames: ['A'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.A:layers.layer-1:width' }]
            }),
            baseItem({
                id: 'message-other',
                timestamp: 1500,
                summary: 'Edit B',
                label: 'Edit B',
                historyItemId: 'history-b',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'B',
                originatingLayerId: 'layer-1',
                updateByteLength: 16,
                changedGlyphNames: ['B'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'B', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.B:layers.layer-1:width' }]
            })
        ];

        const changeLogEntries = [
            createLogEntry({
                timestamp: 1000,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-1',
                historyAction: 'change',
                transactionLabel: 'Resize glyph',
                transactionId: 1,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.A:layers.layer-1:width',
                oldValue: 600,
                newValue: 700
            }),
            createLogEntry({
                timestamp: 1500,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-b',
                historyAction: 'change',
                transactionLabel: 'Edit B',
                transactionId: 2,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.B:layers.layer-1:width',
                oldValue: 600,
                newValue: 620
            }),
            createLogEntry({
                timestamp: 2000,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-undo-1',
                historyAction: 'undo',
                targetHistoryItemId: 'history-1',
                transactionLabel: 'Undo',
                transactionId: null,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.A.layers.layer-1',
                oldValue: undefined,
                newValue: 'undo'
            })
        ];

        mountHistoryView({
            collaborationItems,
            changeLogEntries,
            glyphName: 'A',
            layerId: 'layer-1'
        });

        const rows = [
            ...document.querySelectorAll('.history-entry.history-entry-flat')
        ];
        expect(rows).toHaveLength(2);
        expect(document.body.textContent).toContain('Resize glyph');
        expect(document.body.textContent).toContain('Undo');
        expect(document.body.textContent).toContain(
            '1 hidden · other undo surface'
        );
        expect(
            rows.every(
                (row) =>
                    !row.className.includes('history-entry-cmdz-unreachable')
            )
        ).toBe(true);
    });

    test('resolves originating layer id to the Master display name', () => {
        resetLogCounter();

        const collaborationItems = [
            baseItem({
                id: 'message-a',
                timestamp: 1000,
                summary: 'Move point',
                label: 'Move point',
                historyItemId: 'history-a',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1',
                updateByteLength: 16,
                changedGlyphNames: ['A'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.A:layers.layer-1:width' }]
            })
        ];

        mountHistoryView({
            collaborationItems,
            changeLogEntries: [],
            showUnreachable: true,
            fontModel: {
                stations: [{ id: 'master-regular', name: { dflt: 'Regular' } }],
                findStation: (id) =>
                    id === 'master-regular'
                        ? { id: 'master-regular', name: { dflt: 'Regular' } }
                        : null,
                getGlyph: () => ({
                    name: 'A',
                    drawings: [
                        {
                            id: 'layer-1',
                            name: 'layer-1',
                            station: {
                                type: 'DefaultForMaster',
                                master: 'master-regular'
                            }
                        }
                    ]
                })
            }
        });

        expect(document.body.textContent).toContain('Drawing · A / Regular');
        expect(document.body.textContent).not.toContain(
            'Drawing · A / layer-1'
        );
    });

    test('labels font-scoped master topology edits as Font even with layer paths', () => {
        resetLogCounter();

        const collaborationItems = [
            baseItem({
                id: 'message-add-master',
                timestamp: 1000,
                summary: 'Add master',
                label: 'Add master',
                historyItemId: 'history-add-master',
                historyAction: 'change',
                undoScope: 'font',
                // Stale path-derived origin must not win over undoScope.
                originatingGlyphName: 'u',
                originatingLayerId: '5d59e801-4022-4fcb-a178-aeb2dbf7453f',
                updateByteLength: 64,
                changedGlyphNames: ['u', 'A'],
                changedLayerIds: ['5d59e801-4022-4fcb-a178-aeb2dbf7453f'],
                workerReplayTargets: [
                    {
                        glyphName: 'u',
                        layerId: '5d59e801-4022-4fcb-a178-aeb2dbf7453f'
                    }
                ],
                changes: [
                    { op: 'set', path: 'axes' },
                    { op: 'set', path: 'masters' },
                    {
                        op: 'set',
                        path: 'glyphs.u:layers.5d59e801-4022-4fcb-a178-aeb2dbf7453f:'
                    }
                ]
            })
        ];

        mountHistoryView({
            collaborationItems,
            changeLogEntries: [],
            showUnreachable: true,
            focusedMainView: 'view-fontinfo'
        });

        expect(document.body.textContent).toContain('Add master');
        expect(document.body.textContent).toContain('Font');
        expect(document.body.textContent).not.toContain('Drawing · u /');
    });

    test('labels glyph-scoped edits as Overview', () => {
        resetLogCounter();

        const collaborationItems = [
            baseItem({
                id: 'message-rename',
                timestamp: 1000,
                summary: 'Rename glyph',
                label: 'Rename glyph',
                historyItemId: 'history-rename',
                historyAction: 'change',
                undoScope: 'glyph',
                originatingGlyphName: null,
                originatingLayerId: null,
                updateByteLength: 16,
                changedGlyphNames: ['A'],
                changedLayerIds: [],
                workerReplayTargets: [],
                changes: [{ op: 'set', path: 'glyphs.A:name' }]
            })
        ];

        mountHistoryView({
            collaborationItems,
            changeLogEntries: [],
            showUnreachable: true,
            focusedMainView: 'view-overview',
            glyphName: 'A',
            layerId: null
        });

        expect(document.body.textContent).toContain('Rename glyph');
        expect(document.body.textContent).toContain('Overview');
        expect(document.body.textContent).not.toContain('Drawing ·');
    });

    test('keeps the previous main-view undo context when History becomes focused', async () => {
        resetLogCounter();

        const collaborationItems = [
            baseItem({
                id: 'message-a',
                timestamp: 1000,
                summary: 'Edit A',
                label: 'Edit A',
                historyItemId: 'history-a',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1',
                updateByteLength: 16,
                changedGlyphNames: ['A'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.A:layers.layer-1:width' }]
            }),
            baseItem({
                id: 'message-overview',
                timestamp: 2000,
                summary: 'Paste glyph',
                label: 'Paste glyph',
                historyItemId: 'history-overview',
                historyAction: 'change',
                undoScope: 'glyph',
                originatingGlyphName: 'B',
                originatingLayerId: null,
                updateByteLength: 16,
                changedGlyphNames: ['B'],
                changedLayerIds: [],
                workerReplayTargets: [],
                changes: [{ op: 'add', path: 'glyphs.B' }]
            })
        ];

        const changeLogEntries = [
            createLogEntry({
                timestamp: 1000,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-a',
                historyAction: 'change',
                transactionLabel: 'Edit A',
                transactionId: 1,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.A:layers.layer-1:width',
                oldValue: 600,
                newValue: 610
            }),
            createLogEntry({
                timestamp: 2000,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-overview',
                historyAction: 'change',
                transactionLabel: 'Paste glyph',
                transactionId: 2,
                op: 'add',
                undoScope: 'glyph',
                path: 'glyphs.B',
                oldValue: undefined,
                newValue: { name: 'B' },
                originatingGlyphName: 'B',
                originatingLayerId: null
            })
        ];

        mountHistoryView({
            collaborationItems,
            changeLogEntries,
            focusedMainView: 'view-overview'
        });

        expect(document.querySelectorAll('.history-entry')).toHaveLength(1);
        expect(document.body.textContent).toContain('Paste glyph');
        expect(document.body.textContent).toContain(
            '1 hidden · other undo surface'
        );

        document.getElementById('view-overview').classList.remove('focused');
        document.getElementById('view-history').classList.add('focused');
        window.dispatchEvent(new Event('viewFocused'));

        return new Promise((resolve) => {
            requestAnimationFrame(() => {
                expect(
                    document.querySelectorAll('.history-entry')
                ).toHaveLength(1);
                expect(document.body.textContent).toContain('Paste glyph');
                expect(window.getHistoryUndoContext().scope).toBe('overview');
                resolve();
            });
        });
    });

    test('shows faded unreachable rows when toggle is on', () => {
        resetLogCounter();

        const collaborationItems = [
            baseItem({
                id: 'message-a',
                timestamp: 1000,
                summary: 'Edit A',
                label: 'Edit A',
                historyItemId: 'history-a',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1',
                updateByteLength: 16,
                changedGlyphNames: ['A'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.A:layers.layer-1:width' }]
            }),
            baseItem({
                id: 'message-b',
                timestamp: 2000,
                summary: 'Edit B',
                label: 'Edit B',
                historyItemId: 'history-b',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'B',
                originatingLayerId: 'layer-1',
                updateByteLength: 16,
                changedGlyphNames: ['B'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'B', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.B:layers.layer-1:width' }]
            })
        ];

        const changeLogEntries = [
            createLogEntry({
                timestamp: 1000,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-a',
                historyAction: 'change',
                transactionLabel: 'Edit A',
                transactionId: 1,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.A:layers.layer-1:width',
                oldValue: 600,
                newValue: 610
            }),
            createLogEntry({
                timestamp: 2000,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-b',
                historyAction: 'change',
                transactionLabel: 'Edit B',
                transactionId: 2,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.B:layers.layer-1:width',
                oldValue: 600,
                newValue: 620
            })
        ];

        mountHistoryView({
            collaborationItems,
            changeLogEntries,
            glyphName: 'A',
            layerId: 'layer-1',
            showUnreachable: true
        });

        const rows = [
            ...document.querySelectorAll('.history-entry.history-entry-flat')
        ];
        const editA = rows.find((row) => row.textContent.includes('Edit A'));
        const editB = rows.find((row) => row.textContent.includes('Edit B'));

        expect(editA.className).not.toContain('history-entry-cmdz-unreachable');
        expect(editB.className).toContain('history-entry-cmdz-unreachable');
    });

    test('glyph packets that share a history item render as one commit', () => {
        resetLogCounter();
        const collaborationItems = [
            baseItem({
                id: 'message-c',
                timestamp: 1000,
                summary: 'Add glyphs',
                label: 'Add glyphs',
                historyItemId: 'history-add-glyphs',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1',
                updateByteLength: 16,
                changedGlyphNames: ['A', 'C'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'layer-1' }],
                changes: [{ op: 'add', path: 'glyphs.C' }]
            }),
            baseItem({
                id: 'message-d',
                timestamp: 1001,
                summary: 'Add glyphs',
                label: 'Add glyphs',
                historyItemId: 'history-add-glyphs',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1',
                updateByteLength: 16,
                changedGlyphNames: ['D'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'layer-1' }],
                changes: [{ op: 'add', path: 'glyphs.D' }]
            })
        ];
        const changeLogEntries = [
            createLogEntry({
                timestamp: 1000,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-add-glyphs',
                historyAction: 'change',
                transactionLabel: 'Add glyphs',
                transactionId: 1,
                op: 'add',
                undoScope: 'layer',
                path: 'glyphs.A:layers.layer-1:width',
                oldValue: 600,
                newValue: 700,
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1'
            })
        ];

        mountHistoryView({
            collaborationItems,
            changeLogEntries
        });

        expect(document.querySelectorAll('.history-entry')).toHaveLength(1);
        expect(document.body.textContent).toContain('Add glyphs');
    });

    test('hidden-run marker enables the show-unreachable toggle', () => {
        resetLogCounter();

        const collaborationItems = [
            baseItem({
                id: 'message-a',
                timestamp: 1000,
                summary: 'Edit A',
                label: 'Edit A',
                historyItemId: 'history-a',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'A',
                originatingLayerId: 'layer-1',
                updateByteLength: 16,
                changedGlyphNames: ['A'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'A', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.A:layers.layer-1:width' }]
            }),
            baseItem({
                id: 'message-b',
                timestamp: 2000,
                summary: 'Edit B',
                label: 'Edit B',
                historyItemId: 'history-b',
                historyAction: 'change',
                undoScope: 'layer',
                originatingGlyphName: 'B',
                originatingLayerId: 'layer-1',
                updateByteLength: 16,
                changedGlyphNames: ['B'],
                changedLayerIds: ['layer-1'],
                workerReplayTargets: [{ glyphName: 'B', layerId: 'layer-1' }],
                changes: [{ op: 'set', path: 'glyphs.B:layers.layer-1:width' }]
            })
        ];

        const changeLogEntries = [
            createLogEntry({
                timestamp: 1000,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-a',
                historyAction: 'change',
                transactionLabel: 'Edit A',
                transactionId: 1,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.A:layers.layer-1:width',
                oldValue: 600,
                newValue: 610
            }),
            createLogEntry({
                timestamp: 2000,
                windowId: 'main-1',
                windowRoleLabel: 'main',
                historyItemId: 'history-b',
                historyAction: 'change',
                transactionLabel: 'Edit B',
                transactionId: 2,
                op: 'set',
                undoScope: 'layer',
                path: 'glyphs.B:layers.layer-1:width',
                oldValue: 600,
                newValue: 620
            })
        ];

        mountHistoryView({
            collaborationItems,
            changeLogEntries,
            glyphName: 'A',
            layerId: 'layer-1'
        });

        expect(document.querySelectorAll('.history-entry')).toHaveLength(1);
        document.querySelector('.history-hidden-run').click();

        expect(
            document
                .getElementById('history-show-unreachable-toggle')
                .getAttribute('aria-pressed')
        ).toBe('true');
        expect(document.querySelectorAll('.history-entry')).toHaveLength(2);
        expect(document.body.textContent).toContain('Edit B');
    });

    describe('edit burst indicators', () => {
        const wait = () => new Promise((resolve) => setTimeout(resolve, 40));
        const burstEvent = (detail) =>
            window.dispatchEvent(
                new CustomEvent('editBurst', {
                    detail: {
                        burstId: 'burst-1',
                        key: 'kerning:A:V',
                        origin: 'local',
                        ticks: 1,
                        ...detail
                    }
                })
            );
        const mountWithRow = () => {
            resetLogCounter();
            mountHistoryView({
                collaborationItems: [
                    baseItem({
                        id: 'message-1',
                        timestamp: 1000,
                        summary: 'Edit kerning pair',
                        label: 'Edit kerning pair',
                        historyItemId: 'history-1',
                        historyAction: 'change',
                        undoScope: 'layer',
                        originatingGlyphName: 'A',
                        originatingLayerId: 'layer-1',
                        updateByteLength: 12,
                        changedGlyphNames: ['A'],
                        changedLayerIds: ['layer-1'],
                        workerReplayTargets: [
                            { glyphName: 'A', layerId: 'layer-1' }
                        ],
                        changes: [
                            { op: 'set', path: 'glyphs.A:layers.layer-1:width' }
                        ]
                    })
                ],
                changeLogEntries: [
                    createLogEntry({
                        timestamp: 1000,
                        windowId: 'main-1',
                        windowRoleLabel: 'main',
                        historyItemId: 'history-1',
                        historyAction: 'change',
                        transactionLabel: 'Edit kerning pair',
                        transactionId: 1,
                        op: 'set',
                        undoScope: 'layer',
                        path: 'glyphs.A:layers.layer-1:width',
                        oldValue: 600,
                        newValue: 700
                    })
                ]
            });
        };

        test('a tick shows a pen on the row, the end a check', async () => {
            mountWithRow();
            window.isDevelopment = jest.fn(() => true);

            burstEvent({ phase: 'tick', historyItemId: 'history-1' });
            await wait();
            let icon = document.querySelector('.history-burst-indicator');
            expect(icon.textContent).toBe('edit');
            expect(icon.dataset.burstState).toBe('active');
            expect(icon.classList.contains('is-flashing')).toBe(true);

            burstEvent({
                phase: 'finalized',
                historyItemId: 'history-1',
                ticks: 4
            });
            await wait();
            icon = document.querySelector('.history-burst-indicator');
            expect(icon.textContent).toBe('check');
            expect(icon.dataset.burstState).toBe('finalized');
            // The check stays; it does not fade.
            expect(icon.classList.contains('is-flashing')).toBe(false);
        });

        test('a tick restarts the flash on a row that already has the pen', async () => {
            mountWithRow();
            window.isDevelopment = jest.fn(() => true);
            burstEvent({ phase: 'tick', historyItemId: 'history-1' });
            await wait();
            const icon = document.querySelector('.history-burst-indicator');
            icon.classList.remove('is-flashing');

            burstEvent({
                phase: 'tick',
                historyItemId: 'history-1',
                ticks: 2
            });

            expect(icon.classList.contains('is-flashing')).toBe(true);
        });

        test('a gesture that has not committed has a provisional row', async () => {
            mountWithRow();
            window.isDevelopment = jest.fn(() => true);

            burstEvent({
                phase: 'tick',
                burstId: 'live-1',
                key: 'live:layer-1',
                historyItemId: null
            });
            await wait();
            const pending = document.querySelector('.history-entry-pending');
            expect(pending).not.toBeNull();
            expect(pending.textContent).toContain('Editing');

            // The commit names the row; the provisional one goes.
            burstEvent({
                phase: 'finalized',
                burstId: 'live-1',
                key: 'live:layer-1',
                historyItemId: 'history-1'
            });
            await wait();
            expect(document.querySelector('.history-entry-pending')).toBeNull();
            expect(
                document.querySelector('.history-burst-indicator').textContent
            ).toBe('check');
        });

        test('shows nothing outside development', async () => {
            mountWithRow();

            burstEvent({ phase: 'tick', historyItemId: 'history-1' });
            await wait();

            expect(
                document.querySelector('.history-burst-indicator')
            ).toBeNull();
            expect(document.querySelector('.history-entry-pending')).toBeNull();
        });
    });
});
