import {
    openFontDiffPanel,
    renderFontDiffSummaryCard
} from '../js/ui/font-diff-panel/font-diff-panel';
import {
    openFontPreviewLightbox,
    renderFontPreviewCard
} from '../js/ui/font-diff-panel/font-preview-card';

function makeSampleDiff() {
    return {
        isEmpty: false,
        summary: {
            totalOperations: 3,
            glyphsAdded: 0,
            glyphsModified: 1,
            glyphsRemoved: 0,
            kerningChanged: 1,
            featuresChanged: 1,
            fontInfoChanged: 0
        },
        glyphs: [
            {
                id: 'glyph:a',
                name: 'a',
                kind: 'modified',
                drawings: [
                    {
                        drawingId: 'L1',
                        stationId: 'M1',
                        stationName: 'Regular',
                        kind: 'modified',
                        beforeWidth: 500,
                        afterWidth: 620,
                        beforeShapes: [
                            {
                                closed: true,
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Line' },
                                    { x: 400, y: 0, nodetype: 'Line' },
                                    { x: 400, y: 500, nodetype: 'Line' }
                                ]
                            }
                        ],
                        afterShapes: [
                            {
                                closed: true,
                                nodes: [
                                    { x: 0, y: 0, nodetype: 'Line' },
                                    { x: 520, y: 0, nodetype: 'Line' },
                                    { x: 520, y: 500, nodetype: 'Line' }
                                ]
                            }
                        ],
                        beforeAnchors: [],
                        afterAnchors: [],
                        changedFields: ['width', 'outlines']
                    }
                ],
                changedProperties: [],
                operationIndices: [0]
            }
        ],
        kerning: [
            {
                id: 'kern:M1:ltr:a,b',
                kind: 'modified',
                entryType: 'pair',
                stationId: 'M1',
                stationName: 'Regular',
                direction: 'ltr',
                left: 'a',
                right: 'b',
                beforeValue: -20,
                afterValue: -45,
                operationIndices: [1]
            }
        ],
        features: [
            {
                id: 'feat:features:liga:2',
                kind: 'modified',
                section: 'features',
                tag: 'liga',
                beforeCode: 'sub f i by fi;',
                afterCode: 'sub f i by f_i;',
                operationIndices: [2]
            }
        ],
        fontInfo: [],
        operations: []
    };
}

describe('Reusable FontDiff UI components', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('renderFontDiffSummaryCard renders summary, glyph thumbnail, and triggers Inspect/Apply/Discard on unapplied cards only', () => {
        const diff = makeSampleDiff();
        const onInspect = jest.fn();
        const onApply = jest.fn();
        const onDiscard = jest.fn();

        const card = renderFontDiffSummaryCard({
            diff,
            onInspect,
            onApply,
            onDiscard
        });
        document.body.appendChild(card);

        expect(card.textContent).toContain(
            '1 glyph, 1 kerning change, 1 feature'
        );
        expect(card.querySelectorAll('.font-diff-thumb-chip')).toHaveLength(1);
        expect(card.querySelectorAll('.font-diff-cat-chip')).toHaveLength(3);

        card.querySelector('[data-jump-category="features"]').click();
        expect(onInspect).toHaveBeenCalledWith('feat:features:liga:2');

        card.querySelector('.font-diff-thumb-chip').click();
        expect(onInspect).toHaveBeenCalledWith('glyph:a');

        card.querySelector('.font-diff-inspect-btn').click();
        expect(onInspect).toHaveBeenCalledWith();

        card.querySelector('.font-diff-apply-btn').click();
        expect(onApply).toHaveBeenCalledTimes(1);

        card.querySelector('.font-diff-discard-btn').click();
        expect(onDiscard).toHaveBeenCalledTimes(1);

        // Undone cards never show Discard
        const undoneCard = renderFontDiffSummaryCard({
            diff,
            undone: true,
            onInspect,
            onApply,
            onDiscard
        });
        expect(undoneCard.querySelector('.font-diff-discard-btn')).toBeNull();
        expect(undoneCard.querySelector('.font-diff-apply-btn')).not.toBeNull();
    });

    test('openFontDiffPanel renders tree, switches views, filters items, shows conflicts, and applies', async () => {
        const diff = makeSampleDiff();
        const onApply = jest.fn();
        const conflicts = [
            {
                itemId: 'glyph:a',
                path: 'glyphs.a.layers.L1.width',
                reason: 'Modified in live font.',
                baseValue: 500,
                liveValue: 510,
                proposedValue: 620
            }
        ];

        const mounted = openFontDiffPanel({
            diff,
            conflicts,
            onApply
        });

        expect(
            mounted.overlay.querySelector('.font-diff-conflict-banner')
                .textContent
        ).toContain('1 conflict detected');
        expect(
            mounted.overlay.querySelector('.font-diff-glyph-svg')
        ).not.toBeNull();
        expect(
            mounted.overlay.querySelector('.font-diff-metrics-bar').textContent
        ).toContain('500 → 620 (+120)');

        // Switch to Features tab and verify code diff
        mounted.overlay.querySelector('[data-diff-tab="features"]').click();
        expect(
            mounted.overlay.querySelector('.font-diff-code-viewer').textContent
        ).toContain('sub f i by f_i;');

        // Filter items in the active tab
        const filterInput = mounted.overlay.querySelector(
            '.font-diff-filter-input'
        );
        filterInput.value = 'liga';
        filterInput.dispatchEvent(new Event('input'));
        expect(
            mounted.overlay.querySelectorAll('.font-diff-tree-item')
        ).toHaveLength(1);

        // Apply closes modal and passes overwriteConflicts: true
        mounted.overlay.querySelector('.font-diff-panel-apply-btn').click();
        await Promise.resolve();
        expect(onApply).toHaveBeenCalledWith({ overwriteConflicts: true });
        expect(mounted.overlay.isConnected).toBe(false);
    });

    test('renderFontPreviewCard defaults to overlay across modes and lightbox uses Material close icon', () => {
        const card = renderFontPreviewCard({
            svg: '<svg class="font-preview-svg"><path class="font-preview-glyph-path" d="M0 0L10 0Z"/></svg>',
            beforeSvg:
                '<svg class="font-preview-svg"><path class="font-preview-glyph-path" d="M0 0L5 0Z"/></svg>',
            caption: 'Specimen preview',
            mode: 'specimen',
            hasBeforeAfter: true
        });
        document.body.appendChild(card);

        const activeTab = card.querySelector('.font-diff-tab.is-active');
        expect(activeTab?.dataset.previewView).toBe('overlay');
        expect(
            card.querySelector('.font-preview-stage-overlay')
        ).not.toBeNull();
        expect(card.querySelector('.font-preview-enlarge-btn')).toBeNull();

        // Clicking the preview image stage directly opens the lightbox
        card.querySelector('.font-preview-card-stage').click();
        const lightbox = document.querySelector('[data-font-preview-lightbox]');
        expect(lightbox).not.toBeNull();
        expect(
            lightbox?.querySelector(
                '.font-preview-close-btn .material-symbols-outlined'
            )?.textContent
        ).toBe('close');
        expect(
            lightbox?.querySelector('.font-diff-tab.is-active')?.dataset
                .previewView
        ).toBe('overlay');
    });

    test('openFontDiffPanel renders top-level Stations tab, added glyph drawings, and lazy resolveDrawingShapes', () => {
        const resolveDrawingShapes = jest.fn((_glyph, drawing) => {
            drawing.afterShapes = [
                {
                    closed: true,
                    nodes: [
                        { x: 0, y: 0, nodetype: 'Line' },
                        { x: 300, y: 0, nodetype: 'Line' },
                        { x: 300, y: 600, nodetype: 'Line' }
                    ]
                }
            ];
        });
        const diff = {
            isEmpty: false,
            summary: {
                totalOperations: 2,
                stationsChanged: 1,
                glyphsAdded: 0,
                glyphsModified: 1,
                glyphsRemoved: 0,
                kerningChanged: 0,
                featuresChanged: 0,
                fontInfoChanged: 0
            },
            stations: [
                {
                    id: 'station:m-mid',
                    stationId: 'm-mid',
                    name: 'Regular',
                    kind: 'added',
                    beforeLocation: null,
                    afterLocation: { wght: 500 },
                    beforeMetrics: null,
                    afterMetrics: { CapHeight: 700 },
                    fieldChanges: [
                        {
                            label: 'Location · wght',
                            beforeValue: undefined,
                            afterValue: 500
                        },
                        {
                            label: 'Metric · CapHeight',
                            beforeValue: undefined,
                            afterValue: 700
                        }
                    ],
                    operationIndices: [0]
                }
            ],
            glyphs: [
                {
                    id: 'glyph:A',
                    name: 'A',
                    kind: 'modified',
                    drawings: [
                        {
                            drawingId: 'm-mid',
                            stationId: 'm-mid',
                            stationName: 'Regular',
                            drawingKind: 'station',
                            kind: 'added',
                            beforeWidth: null,
                            afterWidth: 600,
                            beforeShapes: [],
                            afterShapes: [],
                            beforeAnchors: [],
                            afterAnchors: [],
                            changedFields: ['added drawing', 'outlines']
                        }
                    ],
                    changedProperties: [],
                    operationIndices: [1]
                }
            ],
            kerning: [],
            features: [],
            fontInfo: [],
            operations: []
        };

        const mounted = openFontDiffPanel({
            diff,
            title: 'Preview New Station',
            initialCategory: 'stations',
            resolveDrawingShapes
        });

        // Stations is a top-level tab and active initially
        const stationsTab = mounted.overlay.querySelector(
            '[data-diff-tab="stations"]'
        );
        expect(stationsTab).not.toBeNull();
        expect(stationsTab.classList.contains('is-active')).toBe(true);
        expect(mounted.overlay.textContent).toContain('Regular');
        expect(mounted.overlay.textContent).toContain('Location: wght: 500');
        expect(mounted.overlay.textContent).toContain('Metric · CapHeight');

        // Switch to Glyphs tab: single added drawing still shows its tab with Added badge & resolves shapes lazily
        mounted.overlay.querySelector('[data-diff-tab="glyphs"]').click();
        expect(resolveDrawingShapes).toHaveBeenCalledTimes(1);
        const drawingTab = mounted.overlay.querySelector(
            '.font-diff-station-tabs .font-diff-tab'
        );
        expect(drawingTab).not.toBeNull();
        expect(drawingTab.textContent).toContain('Regular');
        expect(drawingTab.textContent).toContain('Added');
        expect(
            mounted.overlay.querySelector('.font-diff-glyph-svg')
        ).not.toBeNull();
        expect(
            mounted.overlay.querySelector('.font-diff-metrics-bar').textContent
        ).toContain('Width: 600');
    });
});
