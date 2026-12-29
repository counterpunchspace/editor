import tippy, { type Instance as TippyInstance } from 'tippy.js';
import { Logger } from './logger';
import {
    discoverCompileFilters,
    discoveredCompileFilters,
    invalidateCompileFilterCache,
    linkedCompileFilterIds,
    linkedCompileFilters,
    setLinkedCompileFilters,
    setupCompileFilter,
    takedownCompileFilter,
    retireLegacyCompileFilterGuides,
    ensureHarakatMinimums
} from './compile-filter-host';
import {
    getInktrapConfig,
    setInktrapConfig,
    type InktrapConfig
} from './inktrap-engine';
import { isProduction } from './settings';
import { fontCompilation } from './font-compilation';
import { attachTopRowSidebarInterpolation } from './top-row-sidebar-interpolation';
import { getFontInfoSection, setFontInfoSection } from './window-ui-state';
import {
    runBridgeTransaction,
    type BridgeTransactionHost
} from './bridge-transaction';
import type { TransactionHistoryTarget } from './patch-sync-engine';
import type { Babelfont } from './babelfont';
import {
    canonicalAxisRulesKey,
    cloneJsonValue,
    isDeepEqual,
    unwrapLiveMutableValue,
    type Font as BabelfontModelFont
} from './babelfont-model';
import type { StationTopologyGate } from './filesystem-plugins/filesystem-plugin';
import {
    categorizeFeaturesForShaper,
    extractFontLanguageSystems,
    getFeatureExecutionOrder,
    getFeatureName,
    groupScriptsByShaper,
    isDiscretionary,
    parseFeatureClassGlyphMembers,
    resolveFeatureClassGlyphs,
    validateFeatureTag
} from './opentype-features';
import { generateStableId } from './change-bridge-ydoc';
import { extractPrimaryFeatureIssue } from './feature-error-parser';
import { pluginSettingsRegistry } from './plugin-settings/plugin-settings-registry';
import { featureGeneratorEngine } from './skills/feature-generator-engine';
import { GENERATOR_KEY, generatorStamp } from './skills/managed-features';
import {
    confirmAutomaticFeaturesTakeover,
    enableAutomaticFeatures
} from './automatic-features-takeover';
import { beginLoadingCursor, endLoadingCursor } from './loading-cursor';
import { reportRefusedEdit } from './glyph-canvas/edit-refusal-notice';
import { trackPendingCommit } from './pending-edits';
import {
    computeFontDiff,
    resolveDrawingShapesOnDemand
} from './font-diff/font-diff-model';
import { openFontDiffPanel } from './ui/font-diff-panel/font-diff-panel';
import {
    closeRustDoc,
    copyRustDoc,
    retainRustDocHandle,
    runRustAddAxis,
    runRustAddStation,
    type RustAddAxisRequest
} from './rust-doc-store';
import {
    attachCursorContextMenu,
    createBackdropTippyMenu,
    getTheme,
    setupMenuKeyboardNav
} from './tippy-utils';
import {
    areLocalizedStringValuesEqual,
    applyLocalizedStringEdit,
    createLocalizedStringEditor,
    normalizeLocalizedStringValue,
    type LocalizedStringEditorHandle,
    type LocalizedStringEditorOptions
} from './localized-string-editor';
import { trackOpenFont } from './edit-target';
import { designspaceToUserspace, userspaceToDesignspace } from './locations';
import type { DesignspaceLocation, UserspaceLocation } from './locations';
import { openAddAxisDialog } from './add-axis-dialog';
import type { AxisDialogFont } from './add-axis-plan';
import { AxisMapEditor } from './axis-map-editor';
import { bindModalEscape, type ModalEscapeBinding } from './ui/modal-escape';
import {
    mountModalOverlay,
    showChoiceDialog,
    type MountedModalOverlay
} from './ui/confirm-dialog';
import { showFeatureTagDialog } from './feature-tag-dialog';
import {
    planClassReferenceRename,
    uniqueFeaName,
    validateFeaName,
    type FeaNamedKind
} from './features-structure';
import {
    isHiddenStationMetricsPanelKey,
    parseScopedMetricKey,
    scriptMetricKey
} from './glyph-canvas/vertical-metrics';
import {
    CORE_STATION_METRICS,
    GLYPHS_METRIC_SCRIPTS,
    SCRIPT_METRIC_TYPES,
    coreMetricKey,
    coreZoneKey,
    createMetricsPreview,
    findMetricKey,
    glyphsScriptLabel,
    isStructuredStationMetricKey,
    italicAngleKey,
    lineSpacingDefaults,
    scriptsWithMetrics
} from './font-info-station-metrics';
// Import FEA mode for Ace Editor (registers the mode automatically)
import './mode-fea';
import { escapeHtml as escapeFeatureHtml } from './ui/escape-html';
import { createButton, createEl } from './ui/dom';
const console = new Logger('FontInfo');

function createLabeledTable(
    className: string,
    headers: readonly string[]
): { table: HTMLTableElement; tbody: HTMLTableSectionElement } {
    const table = createEl('table', className);
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const title of headers) {
        const cell = createEl('th', undefined, title);
        cell.scope = 'col';
        headRow.appendChild(cell);
    }
    thead.appendChild(headRow);
    const tbody = document.createElement('tbody');
    table.append(thead, tbody);
    return { table, tbody };
}

const FEATURE_CODE_COMPILE_DEBOUNCE_MS = 5000;

const FEATURE_ITEM_NOUN: Record<FeatureItemType, string> = {
    prefix: 'prefix',
    class: 'class',
    feature: 'feature'
};

/** Section title in the Features sidebar, with add and delete buttons. */
function featuresSectionHeaderHtml(
    title: string,
    type: FeatureItemType
): string {
    const noun = FEATURE_ITEM_NOUN[type];
    return `
        <div class="sidebar-section-title features-section-header">
            <span>${title}</span>
            <span class="editor-drawings-header-actions">
                <button type="button" class="editor-drawing-add-button" data-features-action="add" data-features-type="${type}" aria-label="Add ${noun}" title="Add ${noun}">+</button>
                <button type="button" class="editor-drawing-add-button" data-features-action="remove" data-features-type="${type}" aria-label="Delete ${noun}" title="Delete ${noun}" disabled>−</button>
            </span>
        </div>`;
}

/**
 * Fill `element` with a prefix or class name that a narrow sidebar may wrap
 * at camelCase boundaries and after “.”, “_” and “-”.
 */
function setBreakableName(element: HTMLElement, name: string): void {
    element.replaceChildren();
    name.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[._-])/).forEach((part, index) => {
        if (index > 0) element.appendChild(document.createElement('wbr'));
        element.appendChild(document.createTextNode(part));
    });
}

function featureSourceHeaderText(
    stamp: { generator: string; capability: string },
    summary?: string
): string {
    const identity = [stamp.generator, stamp.capability]
        .filter(Boolean)
        .join(' · ');
    if (summary && summary !== stamp.generator)
        return `${summary} · ${identity}`;
    return identity;
}

type FontInfoTab =
    | 'general'
    | 'names'
    | 'axes'
    | 'masters'
    | 'instances'
    | 'custom_ot_values'
    | 'features'
    | 'compile_filters';
type TrackedRecord = {
    /** Station or instance id, or axis tag. */
    key: string | undefined;
    /** Run `commit` with the record’s index now, or not if it is gone. */
    withIndex: (commit: (index: number) => void | Promise<void>) => void;
};
type SyncableFontInfoTab = Exclude<FontInfoTab, 'compile_filters'>;
const SYNCABLE_FONT_INFO_TABS: readonly SyncableFontInfoTab[] = [
    'general',
    'names',
    'masters',
    'instances',
    'axes',
    'custom_ot_values',
    'features'
];
type FeatureItemType = 'prefix' | 'class' | 'feature';
type FontNameFieldKey = keyof Babelfont.Names;
type FontRootFieldKey = 'upm' | 'version' | 'note' | 'date';
type CustomOTFieldKey = keyof Babelfont.CustomOTValues;
type InstanceFieldKey = 'id' | 'variable' | 'linked_style';
type RecordDropPlacement = 'before' | 'after';

export type RecordListDragState =
    | { kind: 'idle' }
    | {
          kind: 'dragging';
          fromIndex: number;
          dropTarget: { index: number; placement: RecordDropPlacement } | null;
      }
    | { kind: 'committed' };

export type FeatureCodeEditState =
    | { kind: 'unselected' }
    | { kind: 'clean'; item: SelectedItem; featureTag: string | null }
    | {
          kind: 'dirty-debouncing';
          item: SelectedItem;
          featureTag: string | null;
          timer: number | null;
      };

export class RecordListDragController {
    private state: RecordListDragState = { kind: 'idle' };
    /** Current drag-reorder lifecycle state. */
    get dragState(): RecordListDragState {
        return this.state;
    }
    constructor(
        private readonly options: {
            getItems?: () => HTMLElement[];
            getItemByIndex?: (index: number) => HTMLElement | undefined;
            getContainer: () => HTMLElement | null;
            itemSelector?: string;
            canReorder?: (fromIndex: number, targetIndex: number) => boolean;
            commitOnDragEnd?: boolean;
            onReorder: (fromIndex: number, insertionIndex: number) => void;
            onRefresh?: () => void;
        }
    ) {}
    private resolveItem(index: number): HTMLElement | undefined {
        if (this.options.getItemByIndex)
            return this.options.getItemByIndex(index);
        return this.options.getItems?.()[index];
    }
    onDragStart(event: DragEvent, index: number): void {
        this.clearDropIndicator();
        this.state = { kind: 'dragging', fromIndex: index, dropTarget: null };
        (
            (event.currentTarget as HTMLElement | null) ??
            (event.target as HTMLElement | null)
        )?.classList.add('dragging');
        if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
            try {
                event.dataTransfer.setData('text/plain', String(index));
            } catch {
                // Some test environments expose partial dataTransfer shims.
            }
        }
    }
    onDragOver(event: DragEvent, targetIndex: number): void {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        if (this.state.kind !== 'dragging') return;
        if (
            this.options.canReorder &&
            !this.options.canReorder(this.state.fromIndex, targetIndex)
        ) {
            this.clearDropIndicator();
            return;
        }
        const target = event.currentTarget as HTMLElement | null;
        if (!target) return;
        const rect = target.getBoundingClientRect();
        const placement: RecordDropPlacement =
            event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        this.setDropIndicator(targetIndex, placement);
    }
    onDrop(event: DragEvent, targetIndex: number): void {
        event.preventDefault();
        if (this.state.kind !== 'dragging') {
            this.clearDropIndicator();
            return;
        }
        const originalIndex = this.state.fromIndex;
        const effectiveTargetIndex =
            this.state.dropTarget?.index ?? targetIndex;
        const insertionIndex = this.getDropInsertionIndex(targetIndex);
        this.clearDropIndicator();
        if (insertionIndex === null) {
            this.state = { kind: 'idle' };
            return;
        }
        this.state = { kind: 'committed' };
        if (
            this.options.canReorder &&
            !this.options.canReorder(originalIndex, effectiveTargetIndex)
        )
            return;
        this.options.onReorder(originalIndex, insertionIndex);
    }
    onDragEnd(): void {
        const current = this.state;
        const originalIndex =
            current.kind === 'dragging' ? current.fromIndex : null;
        const targetIndex =
            current.kind === 'dragging'
                ? (current.dropTarget?.index ?? null)
                : null;
        const insertionIndex =
            originalIndex !== null && targetIndex !== null
                ? this.getDropInsertionIndex(targetIndex)
                : null;
        const shouldCommitFallback =
            this.options.commitOnDragEnd !== false &&
            current.kind === 'dragging' &&
            originalIndex !== null &&
            targetIndex !== null &&
            insertionIndex !== null &&
            (!this.options.canReorder ||
                this.options.canReorder(originalIndex, targetIndex));
        this.clearDropIndicator();
        this.state = { kind: 'idle' };
        const selector = this.options.itemSelector ?? '.fontinfo-record-item';
        this.options
            .getContainer()
            ?.querySelectorAll(selector)
            .forEach((item) => item.classList.remove('dragging'));
        if (shouldCommitFallback)
            this.options.onReorder(originalIndex, insertionIndex);
        else if (this.options.onRefresh) {
            const refresh = this.options.onRefresh;
            requestAnimationFrame(() => refresh());
        }
    }
    private setDropIndicator(
        targetIndex: number,
        placement: RecordDropPlacement
    ): void {
        if (this.state.kind !== 'dragging') return;
        if (
            this.state.dropTarget?.index === targetIndex &&
            this.state.dropTarget.placement === placement
        )
            return;
        this.clearDropIndicator();
        const target = this.resolveItem(targetIndex);
        if (!target) return;
        target.classList.add(
            placement === 'before'
                ? 'feature-drop-target-before'
                : 'feature-drop-target-after'
        );
        this.state = {
            kind: 'dragging',
            fromIndex: this.state.fromIndex,
            dropTarget: { index: targetIndex, placement }
        };
    }
    /** Forget a drag whose list was rebuilt: its indices name other records. */
    cancelDrag(): void {
        this.clearDropIndicator();
        this.state = { kind: 'idle' };
    }
    clearDropIndicator(): void {
        if (this.state.kind === 'dragging' && this.state.dropTarget !== null) {
            const previousTarget = this.resolveItem(
                this.state.dropTarget.index
            );
            previousTarget?.classList.remove(
                'feature-drop-target-before',
                'feature-drop-target-after'
            );
            this.state = {
                kind: 'dragging',
                fromIndex: this.state.fromIndex,
                dropTarget: null
            };
        }
    }
    private getDropInsertionIndex(fallbackTargetIndex: number): number | null {
        if (this.state.kind !== 'dragging') return null;
        const targetIndex = this.state.dropTarget?.index ?? fallbackTargetIndex;
        const placement = this.state.dropTarget?.placement ?? 'before';
        return placement === 'after' ? targetIndex + 1 : targetIndex;
    }
}

interface FontInfoSectionConfig {
    id: FontInfoTab;
    label: string;
    usesSearch: boolean;
}

interface FontNameFieldConfig {
    key: FontNameFieldKey;
    label: string;
    nameId: number;
    multiline?: boolean;
    placeholder?: (context: NameFallbackContext) => string;
    note?: (context: NameFallbackContext) => string;
}

interface FontNameGroupConfig {
    title: string;
    description?: string;
    fields: FontNameFieldConfig[];
}

interface CustomOTFieldConfig {
    key: CustomOTFieldKey;
    label: string;
    kind: 'integer' | 'string' | 'number-list';
    helperText?: string;
    exactLength?: number;
    placeholder?: string;
    /** Bits shown as checkboxes for an integer bit field: [bit, label]. */
    bits?: Array<[number, string]>;
}

interface CustomOTGroupConfig {
    title: string;
    description?: string;
    fields: CustomOTFieldConfig[];
}

const FONTINFO_SECTIONS: FontInfoSectionConfig[] = [
    { id: 'general', label: 'General', usesSearch: false },
    { id: 'names', label: 'Names', usesSearch: false },
    { id: 'axes', label: 'Axes', usesSearch: false },
    { id: 'masters', label: 'Stations', usesSearch: false },
    { id: 'instances', label: 'Instances', usesSearch: false },
    { id: 'custom_ot_values', label: 'Custom OT Values', usesSearch: false },
    { id: 'features', label: 'Features', usesSearch: true },
    { id: 'compile_filters', label: 'Compile Filters', usesSearch: false }
];

/** What fontc writes when a name field is empty, worked out from the font. */
interface NameFallbackContext {
    typographicFamily: string;
    typographicSubfamily: string;
    computedFamilyName: string;
    version: string;
    vendor: string;
    postscriptName: string;
}

const nameField = (
    key: FontNameFieldKey,
    label: string,
    nameId: number,
    extra?: Omit<FontNameFieldConfig, 'key' | 'label' | 'nameId'>
): FontNameFieldConfig => ({ key, label, nameId, ...extra });

const otField = (
    key: CustomOTFieldKey,
    label: string,
    kind: CustomOTFieldConfig['kind'],
    placeholder: string,
    helperText: string,
    extra?: Pick<CustomOTFieldConfig, 'exactLength' | 'bits'>
): CustomOTFieldConfig => ({
    key,
    label,
    kind,
    placeholder,
    helperText,
    ...extra
});

// Name IDs and fallbacks follow babelfont's fontir bridge
// (convertors/fontir/static_metadata.rs) and fontir's NameBuilder.
const FONT_NAME_GROUPS: FontNameGroupConfig[] = [
    {
        title: 'Family and style',
        description:
            'How apps list the font and group it with its styles. The compiler builds name IDs 1 and 2 itself, so they can differ from what you type here.',
        fields: [
            nameField('family_name', 'Family Name', 1, {
                placeholder: () => 'Required',
                note: (context) =>
                    `Name ID 1 is this name plus the default station’s name, without a trailing Regular, Bold or Italic: “${context.computedFamilyName}”.`
            }),
            nameField('preferred_subfamily_name', 'Subfamily Name', 2, {
                note: () =>
                    'The compiler always writes Regular, Italic, Bold or Bold Italic here, from the style flags. This field only adds translations of that value.'
            }),
            nameField('typographic_family', 'Typographic Family', 16, {
                placeholder: (context) => context.typographicFamily,
                note: () =>
                    'Left out of the font when it repeats name IDs 1 and 2, unless you type it.'
            }),
            nameField('typographic_subfamily', 'Typographic Subfamily', 17, {
                placeholder: (context) => context.typographicSubfamily,
                note: () =>
                    'Empty: the default station’s name. Left out of the font when it repeats name IDs 1 and 2, unless you type it.'
            }),
            nameField('full_name', 'Full Name', 4, {
                placeholder: (context) =>
                    `${context.typographicFamily} ${context.typographicSubfamily}`
            })
        ]
    },
    {
        title: 'Identifiers',
        description:
            'Machine-readable names. Leave them empty to have the compiler build them from the names above.',
        fields: [
            nameField('version', 'Version String', 5, {
                placeholder: (context) => context.version,
                note: () =>
                    'The compiler adds “;fontc” and its own version to this name, typed or not.'
            }),
            nameField('postscript_name', 'PostScript Name', 6, {
                placeholder: (context) => context.postscriptName,
                note: () =>
                    'A typed value is written as is. Use letters, digits and hyphens only, with no spaces.'
            }),
            nameField(
                'variations_postscript_name_prefix',
                'Variations PostScript Name Prefix',
                25,
                { note: () => 'Not written when empty.' }
            ),
            nameField('unique_id', 'Unique ID', 3, {
                placeholder: (context) =>
                    `${context.version.replace(/^Version /, '')};${context.vendor};${context.postscriptName}`
            })
        ]
    },
    {
        title: 'Credits',
        description: 'Who made the font. Each field is written only when set.',
        fields: [
            nameField('designer', 'Designer', 9),
            nameField('designer_url', 'Designer URL', 12),
            nameField('manufacturer', 'Manufacturer', 8),
            nameField('manufacturer_url', 'Manufacturer URL', 11)
        ]
    },
    {
        title: 'Legal',
        description:
            'Shown in licensing dialogs. Each field is written only when set.',
        fields: [
            nameField('copyright', 'Copyright', 0, { multiline: true }),
            nameField('trademark', 'Trademark', 7),
            nameField('license', 'License', 13, { multiline: true }),
            nameField('license_url', 'License URL', 14)
        ]
    },
    {
        title: 'Description and sample',
        description:
            'Used by font managers. Each field is written only when set.',
        fields: [
            nameField('description', 'Description', 10, { multiline: true }),
            nameField('sample_text', 'Sample Text', 19, { multiline: true })
        ]
    },
    {
        title: 'Legacy and platform-specific',
        description:
            'Only needed for older apps or specific platforms. Each field is written only when set.',
        fields: [
            nameField('compatible_full_name', 'Compatible Full Name', 18),
            nameField('postscript_cid_name', 'PostScript CID Name', 20),
            nameField('wws_family_name', 'WWS Family Name', 21, {
                note: () =>
                    'When set, the compiler also turns on the WWS style flag (fsSelection bit 8).'
            }),
            nameField('wws_subfamily_name', 'WWS Subfamily Name', 22)
        ]
    }
];

// Defaults and effects follow babelfont's fontir bridge
// (convertors/fontir/static_metadata.rs) and fontc's fontbe (os2.rs, head.rs).
const CUSTOM_OT_GROUPS: CustomOTGroupConfig[] = [
    {
        title: 'Font header (head)',
        description:
            'Global rendering values. Empty fields use the compiler’s defaults.',
        fields: [
            otField(
                'head_flags',
                'Flags',
                'integer',
                'Default 3',
                'head.flags. Empty: 3. The compiler always sets bit 1.',
                {
                    bits: [
                        [0, 'Baseline at y = 0'],
                        [1, 'Left sidebearing at x = 0'],
                        [3, 'Scale with whole-pixel sizes'],
                        [11, 'Font data is lossless'],
                        [13, 'Optimized for ClearType']
                    ]
                }
            ),
            otField(
                'head_lowest_rec_ppem',
                'Smallest readable size',
                'integer',
                'Default 6',
                'head.lowestRecPPEM, in pixels per em. Empty: 6.'
            )
        ]
    },
    {
        title: 'Classification (OS/2)',
        description: 'How apps sort the font and match it to other styles.',
        fields: [
            otField(
                'os2_us_weight_class',
                'Weight class',
                'integer',
                'Default 400',
                'usWeightClass, such as 400 Regular or 700 Bold. A font with a wght axis always gets the axis default instead.'
            ),
            otField(
                'os2_us_width_class',
                'Width class',
                'integer',
                'Default 5',
                'usWidthClass from 1 to 9, where 5 is normal. A font with a wdth axis always gets the class nearest the axis default instead.'
            ),
            otField(
                'os2_family_class',
                'Family class',
                'integer',
                'Default 0',
                'sFamilyClass: class in the high byte, subclass in the low byte. Empty: 0, no classification.'
            ),
            otField(
                'os2_panose',
                'PANOSE',
                'number-list',
                '0, 0, 0, 0, 0, 0, 0, 0, 0, 0',
                'Ten numbers in order, separated by commas. Empty: all 0, which means “any”.',
                { exactLength: 10 }
            ),
            otField(
                'os2_vendor_id',
                'Vendor ID',
                'string',
                'Four-character vendor code, e.g. ABCD',
                'achVendID, your four-character vendor code. Empty: NONE. The unique ID (name ID 3) uses it too.'
            )
        ]
    },
    {
        title: 'Embedding and style flags (OS/2)',
        description:
            'Tick the bits you want, or type the number. Empty fields use the compiler’s defaults.',
        fields: [
            otField(
                'os2_fs_type',
                'Embedding (fsType)',
                'integer',
                'Default 0',
                'Embedding permissions. Empty: 0, installable embedding with no restrictions.',
                {
                    bits: [
                        [1, 'Restricted license embedding'],
                        [2, 'Preview and print embedding'],
                        [3, 'Editable embedding'],
                        [8, 'No subsetting'],
                        [9, 'Bitmap embedding only']
                    ]
                }
            ),
            otField(
                'os2_fs_selection',
                'Style flags (fsSelection)',
                'integer',
                'Automatic',
                'Italic, Bold or Regular set here replace the style the compiler works out from the italic angle and the default station’s name; that style also gives name ID 2. Other bits are written as set. The WWS bit is added when WWS Family Name is set.',
                {
                    bits: [
                        [0, 'Italic'],
                        [5, 'Bold'],
                        [6, 'Regular'],
                        [7, 'Use typo metrics for line spacing'],
                        [8, 'Names follow the WWS model'],
                        [9, 'Oblique']
                    ]
                }
            )
        ]
    },
    {
        title: 'Coverage (OS/2)',
        description:
            'Leave all six empty to have the compiler compute them from the encoded characters. If you set any Unicode range, all four are used and empty ones count as 0; the same applies to the two code page ranges.',
        fields: (
            [
                [
                    'os2_unicode_range1',
                    'Unicode Range 1',
                    'ulUnicodeRange1, bits 0–31.'
                ],
                [
                    'os2_unicode_range2',
                    'Unicode Range 2',
                    'ulUnicodeRange2, bits 32–63.'
                ],
                [
                    'os2_unicode_range3',
                    'Unicode Range 3',
                    'ulUnicodeRange3, bits 64–95.'
                ],
                [
                    'os2_unicode_range4',
                    'Unicode Range 4',
                    'ulUnicodeRange4, bits 96–127.'
                ],
                [
                    'os2_code_page_range1',
                    'Code Page Range 1',
                    'ulCodePageRange1, bits 0–31.'
                ],
                [
                    'os2_code_page_range2',
                    'Code Page Range 2',
                    'ulCodePageRange2, bits 32–63.'
                ]
            ] as const
        ).map(([key, label, helper]) =>
            otField(key, label, 'integer', 'Computed', helper)
        )
    },
    {
        title: 'PostScript hinting (CFF)',
        description:
            'The compiler writes TrueType outlines only, with no CFF table, so these values have no effect on the compiled font. They stay in the source and in UFO files.',
        fields: (
            [
                [
                    'cff_blue_values',
                    'BlueValues',
                    '-15, 0, 500, 515, 700, 715',
                    'Alignment zones as bottom and top pairs, separated by commas.'
                ],
                [
                    'cff_other_blues',
                    'OtherBlues',
                    '-250, -235',
                    'More zones below the baseline, in pairs.'
                ],
                [
                    'cff_family_blues',
                    'FamilyBlues',
                    '0, 15, 500, 515',
                    'Zones shared by the family, in pairs.'
                ],
                [
                    'cff_family_other_blues',
                    'FamilyOtherBlues',
                    '-250, -235',
                    'Zones below the baseline shared by the family, in pairs.'
                ],
                [
                    'cff_stem_snap_h',
                    'StemSnapH',
                    '80, 120',
                    'Common horizontal stem thicknesses.'
                ],
                [
                    'cff_stem_snap_v',
                    'StemSnapV',
                    '80, 120',
                    'Common vertical stem thicknesses.'
                ]
            ] as const
        ).map(([key, label, placeholder, helper]) =>
            otField(key, label, 'number-list', placeholder, helper)
        )
    }
];

function formatDateTimeLocal(date?: Date | string): string {
    const normalizedDate =
        date instanceof Date
            ? date
            : typeof date === 'string'
              ? new Date(date)
              : null;
    if (!normalizedDate || Number.isNaN(normalizedDate.getTime())) return '';
    const pad = (value: number): string => value.toString().padStart(2, '0');
    return [
        `${normalizedDate.getFullYear()}-${pad(normalizedDate.getMonth() + 1)}-${pad(normalizedDate.getDate())}`,
        `${pad(normalizedDate.getHours())}:${pad(normalizedDate.getMinutes())}:${pad(normalizedDate.getSeconds())}`
    ].join('T');
}

function parseIntegerInput(rawValue: string): number | undefined | null {
    const trimmedValue = rawValue.trim();
    if (trimmedValue.length === 0) return undefined;
    const nextValue = Number(trimmedValue);
    if (!Number.isInteger(nextValue)) return null;
    return nextValue;
}

/**
 * The default station sits at every axis default (see babelfont's
 * Font::default_master); a single station is always the default.
 */
function findDefaultStation<T extends { location: Record<string, number> }>(
    axes: Babelfont.Axis[],
    stations: T[]
): T | undefined {
    const defaults = userspaceToDesignspace(
        Object.fromEntries(
            axes.map((axis) => [axis.tag, axis.default ?? 0])
        ) as UserspaceLocation,
        axes
    ) as Record<string, number>;
    return (
        stations.find((station) =>
            axes.every(
                (axis) =>
                    (station.location[axis.tag] ?? 0) ===
                    (defaults[axis.tag] ?? 0)
            )
        ) ?? stations[0]
    );
}

/** An axis coordinate for display: at most two decimals, no trailing zeros. */
function formatAxisValue(value: number): string {
    return Number.isFinite(value) ? String(Math.round(value * 100) / 100) : '';
}

function parseNumericInput(rawValue: string): number | undefined | null {
    const trimmedValue = rawValue.trim();
    if (trimmedValue.length === 0) return undefined;
    const nextValue = Number(trimmedValue);
    if (!Number.isFinite(nextValue)) return null;
    return nextValue;
}

function parseDateTimeLocalInput(rawValue: string): Date | null {
    if (!rawValue) return null;
    const nextValue = new Date(rawValue);
    if (Number.isNaN(nextValue.getTime())) return null;
    return nextValue;
}

function parseNumberListInput(
    rawValue: string,
    exactLength?: number
): number[] | undefined | null {
    const trimmedValue = rawValue.trim();
    if (trimmedValue.length === 0) return undefined;
    const nextValue = trimmedValue
        .split(/[\s,]+/)
        .filter((token) => token.length > 0)
        .map((token) => Number(token));
    if (nextValue.some((value) => !Number.isFinite(value))) return null;
    if (exactLength !== undefined && nextValue.length !== exactLength)
        return null;
    return nextValue;
}

function formatNumberListValue(value?: number[] | null): string {
    if (!Array.isArray(value) || value.length === 0) return '';
    return value.join(', ');
}

function getLocalizedDictionarySummary(
    value: Babelfont.I18NDictionary | undefined,
    fallbackLabel: string
): string {
    const normalizedValue = normalizeLocalizedStringValue(value);
    return (
        normalizedValue.dflt ??
        normalizedValue.en ??
        Object.values(normalizedValue)[0] ??
        fallbackLabel
    );
}

function cloneNumericRecord(
    value?: Record<string, number>
): Record<string, number> | undefined {
    return value ? { ...value } : undefined;
}

function getLocationKeys(
    axes: Babelfont.Axis[] | undefined,
    location?: Record<string, number>
): string[] {
    const axisTags = (axes ?? []).map((axis) => axis.tag);
    const extraTags = Object.keys(location ?? {}).filter(
        (tag) => !axisTags.includes(tag)
    );
    return [...axisTags, ...extraTags];
}

function getDisplayLocationPair(
    axes: Babelfont.Axis[] | undefined,
    location?: Record<string, number>
): {
    userspace: Record<string, number>;
    designspace: Record<string, number>;
} {
    const designspace = { ...(location ?? {}) };
    const convertedUserspace = axes?.length
        ? (designspaceToUserspace(
              designspace as Record<string, any>,
              axes
          ) as unknown as Record<string, number>)
        : designspace;
    const userspace: Record<string, number> = { ...convertedUserspace };
    for (const [tag, value] of Object.entries(designspace)) {
        if (userspace[tag] === undefined) userspace[tag] = value;
    }
    return {
        userspace,
        designspace
    };
}

function formatSingleLocationSummary(
    axes: Babelfont.Axis[] | undefined,
    userspace: Record<string, number> | undefined,
    designspace: Record<string, number> | undefined
): string {
    const keys = getLocationKeys(axes, userspace).filter(
        (key, index, allKeys) => allKeys.indexOf(key) === index
    );
    const extraDesignspaceKeys = getLocationKeys(axes, designspace).filter(
        (key) => !keys.includes(key)
    );
    const allKeys = [...keys, ...extraDesignspaceKeys];
    if (allKeys.length === 0) return 'default';
    const summary = allKeys
        .filter(
            (key) =>
                userspace?.[key] !== undefined ||
                designspace?.[key] !== undefined
        )
        .map((key) => {
            const userspaceValue = userspace?.[key];
            const designspaceValue = designspace?.[key];
            return `${key}:${userspaceValue ?? designspaceValue}/${designspaceValue ?? userspaceValue}`;
        })
        .join(', ');
    return summary || 'default';
}

function formatLocationSummary(
    axes: Babelfont.Axis[] | undefined,
    location?: Record<string, number>
): string[] {
    const { userspace, designspace } = getDisplayLocationPair(axes, location);
    return [formatSingleLocationSummary(axes, userspace, designspace)];
}

function asSummaryLines(summary: string | string[]): string[] {
    return Array.isArray(summary) ? summary : [summary];
}

/** Plain JSON records from model wrappers (or plain data): axes, stations, instances. */
function plainRecords<T>(items: readonly object[] | undefined): T[] {
    return items ? (cloneJsonValue(items) as unknown as T[]) : [];
}

function setOrClearLocation(
    target: {
        location?: Record<string, number>;
        data?: { location?: Record<string, number> };
    },
    nextLocation: Record<string, number> | undefined
): void {
    if (nextLocation && Object.keys(nextLocation).length > 0)
        target.location = nextLocation;
    else if (target.data && typeof target.data === 'object')
        delete target.data.location;
    else delete target.location;
}

function isFreeFloatingLayerRecord(layer: Record<string, unknown>): boolean {
    const master = layer.master;
    return (
        !!master &&
        typeof master === 'object' &&
        !Array.isArray(master) &&
        (master as { type?: unknown }).type === 'FreeFloating'
    );
}

function readRawGlyphLayers(glyph: unknown): Record<string, unknown>[] {
    return glyph &&
        typeof glyph === 'object' &&
        'data' in glyph &&
        Array.isArray((glyph as { data?: { layers?: unknown } }).data?.layers)
        ? (
              glyph as {
                  data: { layers: Record<string, unknown>[] };
              }
          ).data.layers
        : [];
}

function cloneKerningValue(value: unknown): unknown {
    if (value instanceof Map) return new Map(value);
    if (value && typeof value === 'object')
        return { ...(value as Record<string, unknown>) };
    return value;
}

function cloneStationRecord(station: Babelfont.Master): Babelfont.Master {
    return {
        ...station,
        name: normalizeLocalizedStringValue(station.name),
        location: cloneNumericRecord(
            station.location as Record<string, number> | undefined
        ),
        metrics: cloneNumericRecord(station.metrics) ?? {},
        kerning: cloneKerningValue(station.kerning) as any,
        kerning_rtl: cloneKerningValue(station.kerning_rtl) as any,
        guides: Array.isArray(station.guides)
            ? cloneJsonValue(station.guides)
            : undefined,
        custom_ot_values: station.custom_ot_values
            ? cloneJsonValue(station.custom_ot_values)
            : undefined,
        format_specific: station.format_specific
            ? cloneJsonValue(station.format_specific)
            : undefined
    };
}

function cloneAxisRecord(axis: Babelfont.Axis): Babelfont.Axis {
    return {
        ...axis,
        name: normalizeLocalizedStringValue(axis.name),
        map: axis.map
            ? axis.map.map(([u, d]) => [u, d] as [number, number])
            : undefined,
        values: axis.values ? cloneJsonValue(axis.values) : undefined,
        format_specific: axis.format_specific
            ? cloneJsonValue(axis.format_specific)
            : undefined
    };
}

function cloneInstanceRecord(instance: Babelfont.Instance): Babelfont.Instance {
    return {
        ...instance,
        name: normalizeLocalizedStringValue(instance.name),
        location: cloneNumericRecord(
            instance.location as Record<string, number> | undefined
        ),
        custom_names: { ...(instance.custom_names ?? {}) },
        format_specific: instance.format_specific
            ? cloneJsonValue(instance.format_specific)
            : undefined
    };
}

function cloneVersionValue(
    value?: [number, number]
): [number, number] | undefined {
    if (!Array.isArray(value) || value.length !== 2) return undefined;
    return [value[0], value[1]];
}

function cloneCustomOTFieldValue(value: unknown): unknown {
    return Array.isArray(value) ? [...value] : value;
}

function areCustomOTFieldValuesEqual(left: unknown, right: unknown): boolean {
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right)) return false;
        if (left.length !== right.length) return false;
        return left.every((item, index) => item === right[index]);
    }
    return left === right;
}

interface SelectedItem {
    type: FeatureItemType;
    key: string | number; // string for prefix/class, number (index) for feature
}

interface FeatureErrorSpanIssue {
    start: number;
    end: number;
    message: string;
    category: string;
    coordinateMode?: 'byte' | 'codeUnit';
}

interface SidebarFeatureErrorTarget {
    type: 'prefix' | 'class' | 'feature';
    key: string | number;
    message: string;
}

type FeatureHistoryScopeTarget = {
    type: FeatureItemType;
    key: string;
    label: string;
};

interface FeatureErrorLocation {
    type: 'prefix' | 'class' | 'feature';
    label: string;
}

interface FeatureSourceBlock {
    type: 'prefix' | 'class' | 'feature';
    key: string | number;
    code: string;
    globalByteStart: number;
    globalByteEnd: number;
    codeByteStart: number;
    globalCodeUnitStart: number;
    globalCodeUnitEnd: number;
    codeUnitStart: number;
}

interface ResolvedFeatureSpanTarget {
    target: FeatureSourceBlock;
    coordinateMode: 'byte' | 'codeUnit';
    normalizedStart: number;
    normalizedEnd: number;
}

const GLYPHS_FEATURE_VARIATION_ATTR_KEY = 'com.schriftgestalt.Glyphs.attr';

/**
 * Permute/remap positional Glyphs 3 `axisRules` (indexed by `font.axes` order)
 * when axes are reordered or removed. Omitted axis slots MUST be `{}` objects
 * (never `null`) so `GlyphsBracketLayers` zips each rule with the right axis.
 */
export function remapFeatureVariationAxisRules(
    axisRules: unknown[],
    previousAxes: Array<{ tag?: string }>,
    nextAxes: Array<{ tag?: string }>
): Record<string, unknown>[] {
    const oldIndexByTag = new Map<string, number>();
    for (let i = 0; i < previousAxes.length; i += 1) {
        const tag = previousAxes[i]?.tag;
        if (typeof tag === 'string' && tag && !oldIndexByTag.has(tag))
            oldIndexByTag.set(tag, i);
    }
    const remapped: Record<string, unknown>[] = nextAxes.map((axis) => {
        const oldIndex =
            typeof axis?.tag === 'string'
                ? oldIndexByTag.get(axis.tag)
                : undefined;
        const rule =
            oldIndex !== undefined && oldIndex < axisRules.length
                ? axisRules[oldIndex]
                : undefined;
        if (rule && typeof rule === 'object' && !Array.isArray(rule))
            return cloneJsonValue(rule as Record<string, unknown>);
        return {};
    });
    while (
        remapped.length > 0 &&
        Object.keys(remapped[remapped.length - 1]!).length === 0
    )
        remapped.pop();
    return remapped;
}

export function collectAxisRulesRemapChanges(
    font: BabelfontModelFont,
    previousAxes: Babelfont.Axis[],
    nextAxes: Babelfont.Axis[]
): {
    changes: Array<{
        op?: 'set' | 'remove';
        path: (string | number)[];
        oldValue: unknown;
        newValue: unknown;
    }>;
    removedLayerKeys: Set<string>;
    applyLocal: () => void;
} {
    const changes: Array<{
        op?: 'set' | 'remove';
        path: (string | number)[];
        oldValue: unknown;
        newValue: unknown;
    }> = [];
    const removedLayerKeys = new Set<string>();
    const localMutations: Array<() => void> = [];
    const axesOrderChanged =
        previousAxes.length !== nextAxes.length ||
        previousAxes.some((axis, i) => axis?.tag !== nextAxes[i]?.tag);
    if (!axesOrderChanged)
        return { changes, removedLayerKeys, applyLocal: () => {} };
    for (const glyph of font.glyphs ?? []) {
        const glyphName = glyph?.name;
        if (typeof glyphName !== 'string' || !glyphName) continue;
        const rawLayers = Array.isArray(
            (glyph as unknown as { data?: { layers?: unknown[] } }).data?.layers
        )
            ? (
                  glyph as unknown as {
                      data: { layers: Record<string, unknown>[] };
                  }
              ).data.layers
            : [];
        const entries: Array<{
            layer: Record<string, unknown>;
            layerId: string;
            fsRecord: Record<string, unknown>;
            attrs: Record<string, unknown>;
            oldRules: unknown[];
            nextRules: Record<string, unknown>[];
            oldKey: string;
            nextKey: string;
        }> = [];
        for (const layer of rawLayers) {
            const layerId = layer?.id;
            if (typeof layerId !== 'string' || !layerId) continue;
            const formatSpecific = layer.format_specific;
            if (
                !formatSpecific ||
                typeof formatSpecific !== 'object' ||
                Array.isArray(formatSpecific)
            )
                continue;
            const fsRecord = formatSpecific as Record<string, unknown>;
            const attrs = fsRecord[GLYPHS_FEATURE_VARIATION_ATTR_KEY];
            if (
                !attrs ||
                typeof attrs !== 'object' ||
                Array.isArray(attrs) ||
                !Array.isArray((attrs as { axisRules?: unknown }).axisRules)
            )
                continue;
            const oldRules = (attrs as { axisRules: unknown[] }).axisRules;
            const nextRules = remapFeatureVariationAxisRules(
                oldRules,
                previousAxes,
                nextAxes
            );
            entries.push({
                layer,
                layerId,
                fsRecord,
                attrs: attrs as Record<string, unknown>,
                oldRules,
                nextRules,
                oldKey: canonicalAxisRulesKey(oldRules),
                nextKey: canonicalAxisRulesKey(nextRules)
            });
        }
        // Unchanged existing families claim their canonical axisRules key first.
        const claimedFamilyByNextKey = new Map<string, string>();
        for (const entry of entries) {
            if (
                entry.nextRules.length > 0 &&
                isDeepEqual(entry.oldRules, entry.nextRules) &&
                !claimedFamilyByNextKey.has(entry.nextKey)
            )
                claimedFamilyByNextKey.set(entry.nextKey, entry.oldKey);
        }
        const removedLayerIds = new Set<string>();
        for (const entry of entries) {
            const existingOwner = claimedFamilyByNextKey.get(entry.nextKey);
            const isEmpty = entry.nextRules.length === 0;
            const isCollision =
                existingOwner !== undefined && existingOwner !== entry.oldKey;
            if (isEmpty || isCollision) {
                removedLayerIds.add(entry.layerId);
                removedLayerKeys.add(`${glyphName}\u0000${entry.layerId}`);
                changes.push({
                    op: 'remove',
                    path: ['glyphs', glyphName, 'layers', entry.layerId],
                    oldValue: cloneJsonValue(entry.layer),
                    newValue: undefined
                });
                continue;
            }
            if (existingOwner === undefined)
                claimedFamilyByNextKey.set(entry.nextKey, entry.oldKey);
            if (isDeepEqual(entry.oldRules, entry.nextRules)) continue;
            const oldFormatSpecific = cloneJsonValue(entry.fsRecord);
            const nextFormatSpecific: Record<string, unknown> = {
                ...cloneJsonValue(entry.fsRecord),
                [GLYPHS_FEATURE_VARIATION_ATTR_KEY]: {
                    ...cloneJsonValue(entry.attrs),
                    axisRules: entry.nextRules
                }
            };
            changes.push({
                path: [
                    'glyphs',
                    glyphName,
                    'layers',
                    entry.layerId,
                    'format_specific'
                ],
                oldValue: oldFormatSpecific,
                newValue: nextFormatSpecific
            });
            localMutations.push(() => {
                entry.layer.format_specific =
                    cloneJsonValue(nextFormatSpecific);
            });
        }
        if (removedLayerIds.size > 0) {
            localMutations.push(() => {
                for (let i = rawLayers.length - 1; i >= 0; i -= 1) {
                    const id = rawLayers[i]?.id;
                    if (typeof id === 'string' && removedLayerIds.has(id))
                        rawLayers.splice(i, 1);
                }
            });
        }
    }
    return {
        changes,
        removedLayerKeys,
        applyLocal: () => {
            for (const mutate of localMutations) mutate();
        }
    };
}

class FontInfoManager {
    private currentTab: FontInfoTab = 'names';
    private generalTab: HTMLElement | null = null;
    private namesTab: HTMLElement | null = null;
    private stationsTab: HTMLElement | null = null;
    private instancesTab: HTMLElement | null = null;
    private axesTab: HTMLElement | null = null;
    private customOTValuesTab: HTMLElement | null = null;
    private featuresTab: HTMLElement | null = null;
    private compileFiltersTab: HTMLElement | null = null;
    private compileFiltersFieldsContainer: HTMLElement | null = null;
    private generalFieldsContainer: HTMLElement | null = null;
    private namesFieldsContainer: HTMLElement | null = null;
    private stationsFieldsContainer: HTMLElement | null = null;
    private instancesFieldsContainer: HTMLElement | null = null;
    private axesFieldsContainer: HTMLElement | null = null;
    private customOTValuesFieldsContainer: HTMLElement | null = null;
    private namesFieldEditors: Map<
        FontNameFieldKey,
        LocalizedStringEditorHandle
    > = new Map();
    private sectionMenuInstance: TippyInstance | null = null;
    private sectionButton: HTMLButtonElement | null = null;
    private tabSyncState = new Map<
        SyncableFontInfoTab,
        'unloaded' | 'pending-sync' | 'fresh'
    >(SYNCABLE_FONT_INFO_TABS.map((tab) => [tab, 'unloaded']));
    private tabRefreshSchedule:
        | { kind: 'idle' }
        | { kind: 'scheduled'; tab: string; force: boolean; rafId: number } = {
        kind: 'idle'
    };
    private isTabStale(tab: SyncableFontInfoTab): boolean {
        return this.tabSyncState.get(tab) !== 'fresh';
    }
    private hasPendingModelSyncRefresh(tab: SyncableFontInfoTab): boolean {
        return this.tabSyncState.get(tab) === 'pending-sync';
    }
    private schedulePendingTabRefresh(
        tab: SyncableFontInfoTab,
        refresh: () => void,
        options?: { requireCurrentTab?: boolean }
    ): void {
        if (
            this.hasPendingModelSyncRefresh(tab) &&
            (options?.requireCurrentTab === false || this.currentTab === tab)
        )
            requestAnimationFrame(refresh);
    }
    /** Show the remote changes that a focused field held back. */
    private refreshTabAfterEditing(): void {
        const tab = this.currentTab;
        if (tab === 'compile_filters' || tab === 'features') return;
        this.schedulePendingTabRefresh(tab, () => {
            if (this.hasPendingModelSyncRefresh(tab))
                this.refreshVisibleTab(tab);
        });
    }
    /**
     * Follow a rendered record by its id (an axis by its tag), because a
     * collaborator can move or delete records while a field has focus.
     */
    private trackRecord(
        kind: 'station' | 'instance' | 'axis',
        index: number
    ): TrackedRecord {
        const isFontOpen = trackOpenFont();
        const keyOf = (i: number): string | undefined =>
            kind === 'axis'
                ? this.getRecord(kind, i)?.tag
                : this.getRecord(kind, i)?.id;
        const tracked: TrackedRecord = {
            key: keyOf(index),
            withIndex: (commit) => {
                if (!isFontOpen()) return;
                const count = this.getRecords(kind).length;
                let i = index;
                if (tracked.key !== undefined && keyOf(i) !== tracked.key) {
                    i = 0;
                    while (i < count && keyOf(i) !== tracked.key) i += 1;
                }
                const commitDone = i < count ? commit(i) : undefined;
                if (commitDone) void trackPendingCommit(commitDone);
            }
        };
        return tracked;
    }
    private markTabFresh(tab: SyncableFontInfoTab): void {
        this.tabSyncState.set(tab, 'fresh');
    }
    private setAllTabsSyncState(state: 'unloaded' | 'pending-sync'): void {
        for (const tab of this.tabSyncState.keys())
            this.tabSyncState.set(tab, state);
    }
    /** Current tab-refresh RAF schedule state. */
    get tabRefreshScheduleState():
        | { kind: 'idle' }
        | { kind: 'scheduled'; tab: string; force: boolean; rafId: number } {
        return this.tabRefreshSchedule;
    }
    private selectedStationIndex = 0;
    private selectedInstanceIndex = 0;
    private selectedAxisIndex = 0;
    private selectedStationIndices: Set<number> = new Set([0]);
    private selectedInstanceIndices: Set<number> = new Set([0]);
    private selectedAxisIndices: Set<number> = new Set([0]);
    private _deleteConfirmationHandler: boolean | null = null;
    private renderedStationListSignature = '';
    private renderedStationTopologyGateSignature = '';
    private renderedInstanceListSignature = '';
    private renderedAxisListSignature = '';
    private readonly stationDragController = new RecordListDragController({
        getItems: () => this.getRecordListItems(this.stationsFieldsContainer),
        getContainer: () => this.stationsFieldsContainer,
        onReorder: (from, to) => this.reorderStationsList(from, to),
        onRefresh: () => this.forceRefreshVisibleStationsContent()
    });
    private readonly instanceDragController = new RecordListDragController({
        getItems: () => this.getRecordListItems(this.instancesFieldsContainer),
        getContainer: () => this.instancesFieldsContainer,
        onReorder: (from, to) => this.reorderInstancesList(from, to),
        onRefresh: () => this.refreshVisibleTab('instances', { force: true })
    });
    private readonly axisDragController = new RecordListDragController({
        getItems: () => this.getRecordListItems(this.axesFieldsContainer),
        getContainer: () => this.axesFieldsContainer,
        onReorder: (from, to) => this.reorderAxesList(from, to),
        onRefresh: () => this.forceRefreshVisibleAxesContent()
    });
    private addStationModalOpen = false;
    private addAxisModalOpen = false;
    private manageFeaturesModalOpen = false;
    private featuresEditor: any = null;
    private featuresEditorInitialized = false;
    private suppressFeatureEditorChange = false;
    private _featureCodeEdit: FeatureCodeEditState = { kind: 'unselected' };
    /** Current feature-code editor selection/dirty/debounce lifecycle state. */
    get featureCodeEditState(): FeatureCodeEditState {
        return this._featureCodeEdit;
    }
    private transitionFeatureCodeEdit(next: FeatureCodeEditState): void {
        if (
            this._featureCodeEdit.kind === 'dirty-debouncing' &&
            this._featureCodeEdit.timer !== null &&
            (next.kind !== 'dirty-debouncing' ||
                next.timer !== this._featureCodeEdit.timer)
        )
            clearTimeout(this._featureCodeEdit.timer);
        this._featureCodeEdit = next;
    }
    private markFeatureCodeClean(): void {
        if (this._featureCodeEdit.kind === 'dirty-debouncing') {
            this.transitionFeatureCodeEdit({
                kind: 'clean',
                item: this._featureCodeEdit.item,
                featureTag: this._featureCodeEdit.featureTag
            });
        }
    }
    private prefixListItems: Map<string, HTMLElement> = new Map();
    private classListItems: Map<string, HTMLElement> = new Map();
    private featureListItems: Map<number, HTMLElement> = new Map();
    private selectedShaper: string = 'default';
    private readonly featureDragController = new RecordListDragController({
        getItemByIndex: (index) => this.featureListItems.get(index),
        getContainer: () => this.featuresTab,
        itemSelector: '.draggable-feature',
        commitOnDragEnd: false,
        canReorder: (fromIndex, targetIndex) => {
            const features = window.currentFontModel?.features?.features;
            if (!features) return false;
            const draggedTag = features[fromIndex]?.[0];
            const targetTag = features[targetIndex]?.[0];
            return Boolean(
                draggedTag &&
                targetTag &&
                isDiscretionary(draggedTag) &&
                isDiscretionary(targetTag)
            );
        },
        onReorder: (fromIndex, insertionIndex) =>
            this.reorderFeaturesList(fromIndex, insertionIndex)
    });
    private pluginSettingsOpenId: string | null = null;
    private pendingGeneratedFeatureReveal = false;
    private featureContextMenu: TippyInstance | null = null;
    private featureContextTarget: {
        type: FeatureItemType;
        key: string | number;
    } | null = null;
    private featureSourcePopup: TippyInstance | null = null;
    // Search-related properties
    private searchInput: HTMLInputElement | null = null;
    private searchTerms: string[] = [];
    private prefixCodeData: Map<string, string> = new Map();
    private classCodeData: Map<string, string> = new Map();
    private featureCodeData: Map<number, { tag: string; code: string }> =
        new Map();
    private searchMarkers: number[] = [];
    private classGlyphMembers: Map<string, Set<string>> = new Map();
    private resizeObserver: ResizeObserver | null = null;
    private featureErrorMarkerId: number | null = null;
    private featureErrorTextMarkerId: number | null = null;
    private featureErrorLineWidget: any = null;
    private aceLineWidgetsCtor: any = null;
    private featureErrorTarget: SidebarFeatureErrorTarget | null = null;
    private featureErrorIssue: FeatureErrorSpanIssue | null = null;
    init() {
        const viewContent = document.querySelector(
            '#view-fontinfo .view-content'
        );
        if (!viewContent) {
            console.error('Font info view content not found');
            return;
        }
        // Create section selector in title bar
        this.createSectionPicker();
        // Initialize search for features tab
        this.initFeaturesSearch();
        // Create content containers
        this.createContentContainers(viewContent as HTMLElement);
        // Show saved or default tab (defer to ensure DOM is ready)
        const savedTab = this.getSavedTab();
        requestAnimationFrame(() => {
            this.switchTab(savedTab);
        });
        // Listen for new font models immediately so stale content clears as
        // soon as the replacement font is installed, not after startup gates.
        window.addEventListener('fontModelReady', () => this.onFontLoaded());
        window.addEventListener('cloudSparseResidencyChanged', () => {
            if (
                this.stationTopologyGateSignature(
                    this.getStationTopologyGate()
                ) !== this.renderedStationTopologyGateSignature
            )
                this.forceRefreshVisibleStationsContent();
        });
        window.addEventListener('fontModelSync', (event) =>
            this.onFontModelSynced(event)
        );
        if (
            typeof document !== 'undefined' &&
            typeof MutationObserver !== 'undefined'
        ) {
            const fontInfoView = document.getElementById('view-fontinfo');
            if (fontInfoView) {
                this.fontInfoVisibilityObserver?.disconnect();
                this.fontInfoVisibilityObserver = new MutationObserver(() => {
                    if (
                        this.pendingHiddenFontModelSync &&
                        !this.isFontInfoHidden()
                    ) {
                        this.pendingHiddenFontModelSync = false;
                        this.onFontModelSynced();
                    }
                });
                this.fontInfoVisibilityObserver.observe(fontInfoView, {
                    attributes: true,
                    attributeFilter: ['class', 'style']
                });
            }
        }
        window.addEventListener('generatedFeaturesChanged', () => {
            this.pendingGeneratedFeatureReveal = true;
            this.onFontModelSynced();
        });
        // Plugin settings are discovered after Pyodide starts. The features
        // list is often painted before that, so refresh it when they arrive.
        window.addEventListener('pluginSettingsRegistered', () => {
            this.loadPluginSettingsList();
            const openId = this.pluginSettingsOpenId;
            if (!openId) return;
            const stillShown = [
                ...pluginSettingsRegistry.pluginsForTarget(
                    'font-info.features'
                ),
                ...pluginSettingsRegistry.pluginsForTarget('font-info.skills')
            ].some((plugin) => plugin.pluginId === openId);
            if (stillShown) this.showPluginSettings(openId);
            else this.closePluginSettingsForm();
        });
        // Set up ResizeObserver to resize the Ace editor continuously during dragging
        this.setupResizeObserver();
        const fontInfoView = document.getElementById('view-fontinfo');
        if (fontInfoView) attachTopRowSidebarInterpolation(fontInfoView);
        // Set up keyboard navigation for feature editor
        this.setupKeyboardNavigation();
        console.log('[FontInfo] Initialized');
    }
    private isViewActive(): boolean {
        const fontInfoView = document.querySelector('#view-fontinfo');
        return fontInfoView?.classList.contains('focused') ?? false;
    }
    private setupResizeObserver() {
        const fontInfoView = document.querySelector('#view-fontinfo');
        if (!fontInfoView) return;
        this.resizeObserver = new ResizeObserver(() => {
            if (this.featuresEditor) {
                this.featuresEditor.resize();
                this.refreshFeatureErrorLineWidgetLayout();
            }
        });
        this.resizeObserver.observe(fontInfoView);
    }
    private setupKeyboardNavigation() {
        document.addEventListener('keydown', (e: KeyboardEvent) => {
            // Only handle arrow keys when font info view is active and features tab is visible
            if (!this.isViewActive()) return;
            if (this.currentTab !== 'features') return;
            if (!this.featuresTab || this.featuresTab.style.display === 'none')
                return;
            // Don't handle if Ace editor has focus
            if (this.featuresEditor && this.featuresEditor.isFocused()) return;
            // Don't handle if focus is in an input or textarea
            const activeElement = document.activeElement;
            if (
                activeElement &&
                (activeElement.tagName === 'INPUT' ||
                    activeElement.tagName === 'TEXTAREA' ||
                    activeElement.getAttribute('contenteditable') === 'true')
            )
                return;
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                this.navigateSidebar('up');
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                this.navigateSidebar('down');
            } else if (
                e.key === 'Enter' &&
                this._featureCodeEdit.kind !== 'unselected' &&
                activeElement?.tagName !== 'BUTTON' &&
                !document.querySelector('.info-popup-overlay')
            ) {
                e.preventDefault();
                this.startRenameItem(
                    this._featureCodeEdit.item.type,
                    this._featureCodeEdit.item.key
                );
            }
        });
    }
    private getAllSidebarItems(): HTMLElement[] {
        // Get all feature-list-item elements in DOM order (prefixes, then classes, then features)
        if (!this.featuresTab) return [];
        return Array.from(
            this.featuresTab.querySelectorAll('.feature-list-item')
        );
    }
    private navigateSidebar(direction: 'up' | 'down') {
        const items = this.getAllSidebarItems();
        if (items.length === 0) return;
        // Find currently selected item
        let currentIndex = -1;
        if (this._featureCodeEdit.kind !== 'unselected') {
            const { type, key } = this._featureCodeEdit.item;
            const selectedElement =
                type === 'prefix'
                    ? this.prefixListItems.get(key as string)
                    : type === 'class'
                      ? this.classListItems.get(key as string)
                      : this.featureListItems.get(key as number);
            if (selectedElement) currentIndex = items.indexOf(selectedElement);
        }
        // Calculate new index
        let newIndex: number;
        if (direction === 'up') {
            newIndex = currentIndex - 1;
            // Don't wrap - stop at top
            if (newIndex < 0) return;
        } else {
            newIndex = currentIndex + 1;
            // Don't wrap - stop at bottom
            if (newIndex >= items.length) return;
        }
        // Get the target item and find its type and key
        const targetItem = items[newIndex];
        if (!targetItem) return;
        // Find the type and key from the stored maps
        let targetType: FeatureItemType | null = null;
        let targetKey: string | number | null = null;
        // Check prefix map
        for (const [key, element] of this.prefixListItems.entries()) {
            if (element === targetItem) {
                targetType = 'prefix';
                targetKey = key;
                break;
            }
        }
        // Check class map
        if (!targetType) {
            for (const [key, element] of this.classListItems.entries()) {
                if (element === targetItem) {
                    targetType = 'class';
                    targetKey = key;
                    break;
                }
            }
        }
        // Check feature map
        if (!targetType) {
            for (const [key, element] of this.featureListItems.entries()) {
                if (element === targetItem) {
                    targetType = 'feature';
                    targetKey = key;
                    break;
                }
            }
        }
        if (targetType && targetKey !== null)
            this.selectItem(targetType, targetKey, true);
    }
    reloadCompileFiltersIfVisible(): void {
        if (this.currentTab !== 'compile_filters') return;
        this.paintCompileFilters();
    }
    private async renderCompileFiltersContent(): Promise<void> {
        const container = this.compileFiltersFieldsContainer;
        const font = window.currentFontModel;
        if (!container || !font) return;
        await discoverCompileFilters();
        this.paintCompileFilters();
    }
    private paintCompileFilters(): void {
        const container = this.compileFiltersFieldsContainer;
        const font = window.currentFontModel;
        if (!container || !font) return;
        const links = linkedCompileFilters(font);
        const byId = new Map(
            discoveredCompileFilters().map((plugin) => [plugin.id, plugin])
        );
        container.replaceChildren();
        const header = createEl('div', 'compile-filter-header');
        header.append(
            createEl(
                'p',
                'compile-filter-intro',
                'Compile filters adjust the font while it is compiled. The source file stays unchanged.'
            ),
            createButton(
                'dialog-button dialog-button-primary',
                'Add filter',
                () => this.openCompileFilterPicker()
            )
        );
        container.appendChild(header);
        const showDevInktraps = !isProduction();
        if (showDevInktraps) {
            container.appendChild(this.renderBuiltInInktrapFilterCard(font));
        }
        if (links.length === 0) {
            container.appendChild(
                createEl(
                    'p',
                    'compile-filter-empty',
                    showDevInktraps
                        ? 'No plugin compile filters in this font.'
                        : 'No compile filters in this font.'
                )
            );
            return;
        }
        const list = createEl('div', 'compile-filter-list');
        for (const link of links) {
            const pluginId = link.id;
            const info = byId.get(pluginId);
            const title = info?.name || pluginId;
            const card = createEl('article', 'compile-filter-card');
            const text = document.createElement('div');
            text.append(
                createEl('h3', 'compile-filter-name', title),
                createEl(
                    'p',
                    'compile-filter-status',
                    link.active ? 'Active' : 'Inactive'
                )
            );
            if (info?.description) {
                text.appendChild(
                    createEl(
                        'p',
                        'compile-filter-description',
                        info.description
                    )
                );
            }
            const toggleLabel = link.active ? 'Deactivate' : 'Activate';
            const actions = createEl('div', 'compile-filter-actions');
            actions.append(
                createButton(
                    link.active
                        ? 'dialog-button'
                        : 'dialog-button dialog-button-primary',
                    toggleLabel,
                    () =>
                        void this.setCompileFilterActive(
                            pluginId,
                            !link.active
                        ),
                    `${toggleLabel} ${title}`
                ),
                createButton(
                    'dialog-button',
                    'Remove',
                    () => void this.unlinkCompileFilter(pluginId),
                    `Remove ${title}`
                )
            );
            card.append(text, actions);
            list.appendChild(card);
        }
        container.appendChild(list);
    }
    private commitInktrapConfig(
        font: BabelfontModelFont,
        label: string,
        next: InktrapConfig
    ): void {
        try {
            const bridge = window.patchSyncEngine;
            runBridgeTransaction(
                bridge,
                label,
                null,
                {
                    compileChangeSource: 'compile-filter',
                    compileEditType: null
                },
                () => {
                    setInktrapConfig(font, next);
                }
            );
            if (!bridge && window.fontManager?.currentFont) {
                window.fontManager.setEditingCompileContext?.(
                    'compile-filter',
                    null
                );
                window.fontManager.currentFont.markDirty?.('compile-filter');
            }
        } catch (error) {
            reportRefusedEdit(error);
        }
        this.paintCompileFilters();
        window.glyphCanvas?.render?.();
    }
    private renderBuiltInInktrapFilterCard(
        font: BabelfontModelFont
    ): HTMLElement {
        const cfg = getInktrapConfig(font);
        const card = createEl('article', 'compile-filter-card');
        card.style.flexDirection = 'column';
        card.style.alignItems = 'stretch';
        card.style.gap = '12px';

        const topRow = document.createElement('div');
        topRow.style.display = 'flex';
        topRow.style.justifyContent = 'space-between';
        topRow.style.alignItems = 'flex-start';
        topRow.style.gap = '12px';

        const text = document.createElement('div');
        text.append(
            createEl('h3', 'compile-filter-name', 'Automatic Inktraps'),
            createEl(
                'p',
                'compile-filter-status',
                cfg.enabled ? 'Active · Built-in' : 'Inactive · Built-in'
            ),
            createEl(
                'p',
                'compile-filter-description',
                'Carves smooth, flat-ended inktraps into sharp inside corners across single contours, self-intersections, and overlapping strokes without boolean overlap removal.'
            )
        );

        const actions = createEl('div', 'compile-filter-actions');
        const toggleLabel = cfg.enabled ? 'Disable' : 'Enable';
        actions.append(
            createButton(
                cfg.enabled
                    ? 'dialog-button'
                    : 'dialog-button dialog-button-primary',
                toggleLabel,
                () => {
                    const liveFont = window.currentFontModel ?? font;
                    const liveCfg = getInktrapConfig(liveFont);
                    this.commitInktrapConfig(
                        liveFont,
                        liveCfg.enabled
                            ? 'Disable automatic inktraps'
                            : 'Enable automatic inktraps',
                        { ...liveCfg, enabled: !liveCfg.enabled }
                    );
                },
                `${toggleLabel} Automatic Inktraps`
            )
        );
        topRow.append(text, actions);
        card.appendChild(topRow);

        if (cfg.enabled) {
            const controls = document.createElement('div');
            controls.style.display = 'grid';
            controls.style.gridTemplateColumns = 'repeat(3, minmax(0, 1fr))';
            controls.style.gap = '10px';
            controls.style.paddingTop = '8px';
            controls.style.borderTop =
                '1px solid var(--border-subtle, rgba(128,128,128,0.2))';

            const makeNumberField = (
                labelText: string,
                value: number,
                min: number,
                max: number,
                step: number,
                onCommit: (val: number) => void
            ) => {
                const wrap = document.createElement('label');
                wrap.style.display = 'flex';
                wrap.style.flexDirection = 'column';
                wrap.style.gap = '4px';
                wrap.style.fontSize = '12px';
                const lbl = document.createElement('span');
                lbl.textContent = labelText;
                lbl.style.opacity = '0.8';
                const input = document.createElement('input');
                input.type = 'number';
                input.min = String(min);
                input.max = String(max);
                input.step = String(step);
                input.value = String(value);
                input.className = 'fontinfo-input';
                input.addEventListener('change', () => {
                    const parsed = Number(input.value);
                    if (Number.isFinite(parsed)) {
                        onCommit(Math.max(min, Math.min(max, parsed)));
                    }
                });
                wrap.append(lbl, input);
                return wrap;
            };

            controls.append(
                makeNumberField(
                    'Trigger angle (°)',
                    cfg.angleThreshold,
                    10,
                    120,
                    1,
                    (v) => {
                        const liveFont = window.currentFontModel ?? font;
                        const liveCfg = getInktrapConfig(liveFont);
                        this.commitInktrapConfig(
                            liveFont,
                            'Change inktrap angle threshold',
                            { ...liveCfg, angleThreshold: v }
                        );
                    }
                ),
                makeNumberField('Length / Depth', cfg.depth, 0, 200, 1, (v) => {
                    const liveFont = window.currentFontModel ?? font;
                    const liveCfg = getInktrapConfig(liveFont);
                    this.commitInktrapConfig(liveFont, 'Change inktrap depth', {
                        ...liveCfg,
                        depth: v
                    });
                }),
                makeNumberField(
                    'End cap width',
                    cfg.endCapWidth,
                    0,
                    120,
                    1,
                    (v) => {
                        const liveFont = window.currentFontModel ?? font;
                        const liveCfg = getInktrapConfig(liveFont);
                        this.commitInktrapConfig(
                            liveFont,
                            'Change inktrap end cap width',
                            { ...liveCfg, endCapWidth: v }
                        );
                    }
                )
            );
            card.appendChild(controls);

            const stations = Array.isArray(font.stations) ? font.stations : [];
            if (stations.length > 1) {
                const stationWrap = document.createElement('div');
                stationWrap.style.display = 'flex';
                stationWrap.style.flexDirection = 'column';
                stationWrap.style.gap = '6px';
                stationWrap.style.paddingTop = '6px';

                const stationTitle = document.createElement('div');
                stationTitle.textContent = 'Per-station overrides (optional)';
                stationTitle.style.fontSize = '11.5px';
                stationTitle.style.opacity = '0.75';
                stationWrap.appendChild(stationTitle);

                for (const st of stations) {
                    const sid = String(st.id || '');
                    if (!sid) continue;
                    const stName =
                        typeof st.name === 'string'
                            ? st.name
                            : (st.name as Record<string, string> | undefined)
                                  ?.dflt || sid;
                    const ov = cfg.stations?.[sid] ?? {};
                    const row = document.createElement('div');
                    row.style.display = 'grid';
                    row.style.gridTemplateColumns = '1.2fr 1fr 1fr';
                    row.style.gap = '8px';
                    row.style.alignItems = 'center';

                    const nameEl = document.createElement('span');
                    nameEl.textContent = stName;
                    nameEl.style.fontSize = '12px';

                    const makeStationInput = (
                        placeholder: string,
                        val: number | undefined,
                        field: 'depth' | 'endCapWidth',
                        max: number
                    ) => {
                        const inp = document.createElement('input');
                        inp.type = 'number';
                        inp.min = '0';
                        inp.max = String(max);
                        inp.step = '1';
                        inp.placeholder = placeholder;
                        inp.value = val !== undefined ? String(val) : '';
                        inp.className = 'fontinfo-input';
                        inp.addEventListener('change', () => {
                            const liveFont = window.currentFontModel ?? font;
                            const liveCfg = getInktrapConfig(liveFont);
                            const nextStations = {
                                ...(liveCfg.stations ?? {})
                            };
                            const nextOv = { ...(nextStations[sid] ?? {}) };
                            const trimmed = inp.value.trim();
                            if (trimmed === '') {
                                delete nextOv[field];
                            } else {
                                const num = Number(trimmed);
                                if (Number.isFinite(num)) {
                                    nextOv[field] = Math.max(
                                        0,
                                        Math.min(max, num)
                                    );
                                }
                            }
                            if (Object.keys(nextOv).length === 0) {
                                delete nextStations[sid];
                            } else {
                                nextStations[sid] = nextOv;
                            }
                            this.commitInktrapConfig(
                                liveFont,
                                `Update inktrap ${field} for ${stName}`,
                                { ...liveCfg, stations: nextStations }
                            );
                        });
                        return inp;
                    };

                    row.append(
                        nameEl,
                        makeStationInput(
                            `Depth (${cfg.depth})`,
                            ov.depth,
                            'depth',
                            200
                        ),
                        makeStationInput(
                            `Cap (${cfg.endCapWidth})`,
                            ov.endCapWidth,
                            'endCapWidth',
                            120
                        )
                    );
                    stationWrap.appendChild(row);
                }
                card.appendChild(stationWrap);
            }
        }
        return card;
    }
    private compileFilterPicker: MountedModalOverlay | null = null;
    private closeCompileFilterPicker(): void {
        this.compileFilterPicker?.close();
        this.compileFilterPicker = null;
    }
    private openCompileFilterPicker(): void {
        this.closeCompileFilterPicker();
        const font = window.currentFontModel;
        if (!font) return;
        const linked = new Set(linkedCompileFilterIds(font));
        const available = discoveredCompileFilters().filter(
            (plugin) => !linked.has(plugin.id)
        );
        const mounted = mountModalOverlay({
            innerHTML: `
                <div class="info-popup" role="dialog" aria-modal="true" aria-labelledby="compile-filter-picker-title">
                    <div class="info-popup-header">
                        <h3 id="compile-filter-picker-title">Add compile filter</h3>
                        <button type="button" class="info-popup-close" aria-label="Close">
                            <span class="material-symbols-outlined">close</span>
                        </button>
                    </div>
                    <div class="info-popup-content"></div>
                </div>`,
            closeSelector: '.info-popup-close',
            attributes: { tabindex: '-1' },
            onDismiss: () => {
                this.compileFilterPicker = null;
            }
        });
        this.compileFilterPicker = mounted;
        const content = mounted.overlay.querySelector(
            '.info-popup-content'
        ) as HTMLElement;
        if (available.length === 0) {
            content.appendChild(
                createEl(
                    'p',
                    'compile-filter-description',
                    discoveredCompileFilters().length === 0
                        ? 'No compile filters are installed in this editor.'
                        : 'Every available compile filter is already in this font.'
                )
            );
        } else {
            const choices = createEl('div', 'compile-filter-choices');
            for (const plugin of available) {
                const label = plugin.name || plugin.id;
                const choice = createEl('div', 'compile-filter-choice');
                const text = document.createElement('div');
                text.appendChild(createEl('div', 'compile-filter-name', label));
                if (plugin.description) {
                    text.appendChild(
                        createEl(
                            'p',
                            'compile-filter-description',
                            plugin.description
                        )
                    );
                }
                choice.append(
                    text,
                    createButton(
                        'dialog-button dialog-button-primary',
                        'Add',
                        () => {
                            this.closeCompileFilterPicker();
                            void this.linkCompileFilter(plugin.id);
                        },
                        `Add ${label}`
                    )
                );
                choices.appendChild(choice);
            }
            content.appendChild(choices);
        }
        (
            mounted.overlay.querySelector(
                '.info-popup-close'
            ) as HTMLElement | null
        )?.focus();
    }
    private async mutateLinkedCompileFilters(
        label: string,
        updateLinks: (
            links: ReturnType<typeof linkedCompileFilters>
        ) => ReturnType<typeof linkedCompileFilters> | null,
        beforeTx?: (font: BabelfontModelFont) => Promise<boolean | void>
    ): Promise<void> {
        const font = window.currentFontModel;
        if (!font) return;
        try {
            if (beforeTx) {
                const proceed = await beforeTx(font);
                if (proceed === false || window.currentFontModel !== font)
                    return;
            }
            runBridgeTransaction(
                window.patchSyncEngine,
                label,
                null,
                {
                    compileChangeSource: 'compile-filter',
                    compileEditType: null
                },
                () => {
                    const nextLinks = updateLinks(linkedCompileFilters(font));
                    if (nextLinks) setLinkedCompileFilters(font, nextLinks);
                    invalidateCompileFilterCache();
                }
            );
        } catch (error) {
            reportRefusedEdit(error);
        }
        await this.renderCompileFiltersContent();
        if (window.currentFontModel === font)
            this.refreshActiveCanvasTransientAnchors();
    }
    private async linkCompileFilter(pluginId: string): Promise<void> {
        await this.mutateLinkedCompileFilters(
            'Add compile filter',
            (links) =>
                links.some((link) => link.id === pluginId)
                    ? null
                    : [...links, { id: pluginId, active: false }],
            async (font) => {
                // The id list is its own commit. Defaults and leftover guides
                // commit separately so this item stays the compile-filters key.
                await retireLegacyCompileFilterGuides();
                if (window.currentFontModel !== font) return false;
                if (pluginId === 'de.yanone.harakat' || pluginId === 'harakat')
                    ensureHarakatMinimums(font);
                else await setupCompileFilter(pluginId);
            }
        );
    }
    private refreshActiveCanvasTransientAnchors(): void {
        window.glyphCanvas?.outlineEditor?.invalidateTransientAnchors?.();
    }
    private async setCompileFilterActive(
        pluginId: string,
        active: boolean
    ): Promise<void> {
        await this.mutateLinkedCompileFilters(
            active ? 'Activate compile filter' : 'Deactivate compile filter',
            (links) =>
                links.map((link) =>
                    link.id === pluginId ? { ...link, active } : link
                )
        );
    }
    private async unlinkCompileFilter(pluginId: string): Promise<void> {
        await this.mutateLinkedCompileFilters(
            'Remove compile filter',
            (links) => links.filter((link) => link.id !== pluginId),
            async () => {
                await takedownCompileFilter(pluginId);
            }
        );
    }
    private getSavedTab(): FontInfoTab {
        const saved = getFontInfoSection();
        if (
            saved === 'general' ||
            saved === 'names' ||
            saved === 'axes' ||
            saved === 'masters' ||
            saved === 'instances' ||
            saved === 'custom_ot_values' ||
            saved === 'features' ||
            saved === 'compile_filters'
        )
            return saved;
        return 'names'; // Default to names tab
    }
    private getCurrentSectionConfig(): FontInfoSectionConfig {
        return (
            FONTINFO_SECTIONS.find(
                (section) => section.id === this.currentTab
            ) ?? FONTINFO_SECTIONS[0]
        );
    }
    private createSectionMenuHtml(): string {
        const currentSection = this.getCurrentSectionConfig();
        return `
            <div class="plugin-menu" tabindex="0" role="menu" aria-label="Font info sections">
                ${FONTINFO_SECTIONS.map((section) => {
                    const isActive = section.id === currentSection.id;
                    return `
                        <div class="plugin-menu-item" data-section="${section.id}" role="menuitemradio" aria-checked="${isActive}" tabindex="-1">
                            <span class="plugin-menu-check material-symbols-outlined${isActive ? '' : ' empty'}">${isActive ? 'check' : ''}</span>
                            <span>${section.label}</span>
                        </div>
                    `;
                }).join('')}
            </div>
        `;
    }
    private refreshSectionPicker() {
        const currentSection = this.getCurrentSectionConfig();
        const searchControl = document.getElementById(
            'fontinfo-search-control'
        );
        const buttonLabel = this.sectionButton?.querySelector(
            '.fontinfo-section-button-label'
        );
        if (buttonLabel) buttonLabel.textContent = currentSection.label;
        if (this.sectionMenuInstance)
            this.sectionMenuInstance.setContent(this.createSectionMenuHtml());
        if (searchControl) {
            searchControl.style.display = currentSection.usesSearch
                ? ''
                : 'none';
        }
    }
    private createSectionPicker() {
        const titleBar = document.querySelector(
            '#view-fontinfo .view-title-bar'
        );
        if (!titleBar) return;
        // Create view-title-right container if it doesn't exist
        let titleBarRight = titleBar.querySelector(
            '.view-title-right'
        ) as HTMLElement;
        if (!titleBarRight) {
            titleBarRight = createEl('div', 'view-title-right');
            titleBar.appendChild(titleBarRight);
        }
        titleBarRight.querySelector('.fontinfo-section-button')?.remove();
        this.sectionButton = createEl(
            'button',
            'view-title-button fontinfo-section-button'
        );
        this.sectionButton.type = 'button';
        this.sectionButton.innerHTML = `
            <span class="fontinfo-section-button-label">Names</span>
            <span class="material-symbols-outlined">expand_more</span>
        `;
        titleBarRight.appendChild(this.sectionButton);
        this.sectionMenuInstance = createBackdropTippyMenu(this.sectionButton, {
            backdropClass: 'fontinfo-section-menu-backdrop',
            activeClass: 'fontinfo-section-button-active',
            content: this.createSectionMenuHtml(),
            placement: 'bottom-end',
            offset: [0, 4],
            onCreate: (instance) => {
                instance.popper.addEventListener('click', (event) => {
                    const item = (event.target as HTMLElement).closest(
                        '.plugin-menu-item'
                    );
                    const nextSection = item?.getAttribute(
                        'data-section'
                    ) as FontInfoTab | null;
                    if (!nextSection) return;
                    instance.hide();
                    this.switchTab(nextSection);
                });
            },
            onShown: (instance) => {
                const menu = instance.popper.querySelector('.plugin-menu');
                if (menu) setupMenuKeyboardNav(menu);
            }
        });
        this.sectionButton.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (this.sectionMenuInstance?.state.isVisible)
                this.sectionMenuInstance.hide();
            else {
                this.refreshSectionPicker();
                this.sectionMenuInstance?.show();
            }
        });
        this.refreshSectionPicker();
    }
    private initFeaturesSearch() {
        // Find search input in DOM
        this.searchInput = document.getElementById(
            'fontinfo-search-input'
        ) as HTMLInputElement;
        if (this.searchInput) {
            // Listen for input changes
            this.searchInput.addEventListener('input', (e) => {
                const value = (e.target as HTMLInputElement).value.trim();
                this.searchTerms = value
                    .split(/\s+/)
                    .filter((term) => term.length > 0)
                    .map((term) => term.toLowerCase());
                this.applyFeaturesSearch();
            });
            // Listen for keyboard shortcut (Cmd+F)
            document.addEventListener('keydown', (e) => {
                if (
                    (e.metaKey || e.ctrlKey) &&
                    e.key === 'f' &&
                    this.isViewActive() &&
                    this.currentTab === 'features'
                ) {
                    e.preventDefault();
                    if (this.searchInput) {
                        this.searchInput.focus();
                        this.searchInput.select();
                    }
                }
                // Escape key clears selection and filters
                if (
                    !e.defaultPrevented &&
                    e.key === 'Escape' &&
                    this.isViewActive() &&
                    this.currentTab === 'features'
                ) {
                    // Only handle if search input is focused or there's an active selection
                    if (
                        this.searchInput &&
                        this.searchInput === document.activeElement
                    )
                        this.searchInput.blur();
                    if (this.searchTerms.length > 0) {
                        this.searchTerms = [];
                        if (this.searchInput) this.searchInput.value = '';
                        this.applyFeaturesSearch();
                    }
                }
            });
        }
    }
    private applyFeaturesSearch() {
        if (!this.featuresTab) return;
        const prefixesList = document.getElementById('prefixes-list');
        const classesList = document.getElementById('classes-list');
        const featuresList = document.getElementById('features-list');
        const hasSearch = this.searchTerms.length > 0;
        const matchesAllTerms = (text: string): boolean => {
            const lower = text.toLowerCase();
            return this.searchTerms.every((term) => lower.includes(term));
        };
        const filterList = <K>(
            container: HTMLElement | null,
            items: Map<K, HTMLElement>,
            predicate: (key: K) => boolean
        ): boolean => {
            if (!container) return false;
            let hasVisible = false;
            items.forEach((element, key) => {
                const visible = !hasSearch || predicate(key);
                element.style.display = visible ? '' : 'none';
                if (visible) hasVisible = true;
            });
            return hasVisible;
        };
        const matchingClasses = new Set<string>();
        if (hasSearch) {
            this.classGlyphMembers.forEach((_, className) => {
                for (const glyph of this.getAllGlyphsInClass(className)) {
                    if (matchesAllTerms(glyph)) {
                        matchingClasses.add(className);
                        break;
                    }
                }
            });
        }
        const hasVisiblePrefixes = filterList(
            prefixesList,
            this.prefixListItems,
            (key) =>
                matchesAllTerms(`${key} ${this.prefixCodeData.get(key) || ''}`)
        );
        const hasVisibleClasses = filterList(
            classesList,
            this.classListItems,
            (key) =>
                matchesAllTerms(
                    `${key} ${this.classCodeData.get(key) || ''}`
                ) || matchingClasses.has(key)
        );
        const hasVisibleFeatures = filterList(
            featuresList,
            this.featureListItems,
            (key) => {
                const codeData = this.featureCodeData.get(key);
                if (
                    codeData &&
                    matchesAllTerms(`${codeData.tag} ${codeData.code || ''}`)
                ) {
                    return true;
                }
                if (codeData?.code) {
                    for (const className of matchingClasses) {
                        if (codeData.code.includes('@' + className)) {
                            return true;
                        }
                    }
                }
                return false;
            }
        );
        if (featuresList) {
            // Hide section separators that don't have any visible features
            if (hasSearch) {
                const allChildren = Array.from(featuresList.children);
                let currentSeparator: Element | null = null;
                let hasVisibleFeatureInSection = false;
                allChildren.forEach((child) => {
                    if (child.classList.contains('feature-section-separator')) {
                        // Hide previous separator if no visible features in its section
                        if (currentSeparator && !hasVisibleFeatureInSection) {
                            (currentSeparator as HTMLElement).style.display =
                                'none';
                        }
                        currentSeparator = child;
                        hasVisibleFeatureInSection = false;
                    } else if (child.classList.contains('feature-list-item')) {
                        if ((child as HTMLElement).style.display !== 'none')
                            hasVisibleFeatureInSection = true;
                    }
                });
                // Handle the last separator
                if (currentSeparator && !hasVisibleFeatureInSection)
                    (currentSeparator as HTMLElement).style.display = 'none';
            } else {
                // Show all separators when no search
                const separators = featuresList.querySelectorAll(
                    '.feature-section-separator'
                );
                separators.forEach((sep: Element) => {
                    (sep as HTMLElement).style.display = '';
                });
            }
        }
        // Show/hide section titles based on whether they have visible items
        const sidebar = this.featuresTab.querySelector('.features-sidebar');
        if (sidebar) {
            const sectionTitles = sidebar.querySelectorAll(
                '.sidebar-section-title'
            );
            sectionTitles.forEach((title: Element, index: number) => {
                let hasVisibleItems = false;
                if (index === 0) hasVisibleItems = hasVisiblePrefixes;
                else if (index === 1) hasVisibleItems = hasVisibleClasses;
                else if (index === 2) hasVisibleItems = hasVisibleFeatures;
                (title as HTMLElement).style.display =
                    hasVisibleItems || this.searchTerms.length === 0
                        ? ''
                        : 'none';
            });
        }
        // Update search highlighting in editor
        this.highlightSearchTermsInEditor();
    }
    private addSearchHighlightRange(
        RangeCtor: new (
            startRow: number,
            startCol: number,
            endRow: number,
            endCol: number
        ) => unknown,
        startIndex: number,
        length: number
    ): void {
        if (!this.featuresEditor) return;
        const doc = this.featuresEditor.session.doc;
        const startPos = doc.indexToPosition(startIndex);
        const endPos = doc.indexToPosition(startIndex + length);
        const range = new RangeCtor(
            startPos.row,
            startPos.column,
            endPos.row,
            endPos.column
        );
        const markerId = this.featuresEditor.session.addMarker(
            range,
            'ace_search_highlight',
            'text'
        );
        this.searchMarkers.push(markerId);
    }
    private highlightSearchTermsInEditor() {
        if (!this.featuresEditor) return;
        // Clear existing markers
        this.searchMarkers.forEach((id) =>
            this.featuresEditor.session.removeMarker(id)
        );
        this.searchMarkers = [];
        // If no search terms, don't add any markers
        if (this.searchTerms.length === 0) return;
        // Get the Range class from Ace
        const Range = window.ace.require('ace/range').Range;
        const content = this.featuresEditor.getValue();
        // Find and highlight each occurrence of each search term
        this.searchTerms.forEach((term) => {
            // Escape special regex characters in the search term
            const escapedTerm = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(escapedTerm, 'gi');
            let match;
            while ((match = regex.exec(content)) !== null) {
                this.addSearchHighlightRange(
                    Range,
                    match.index,
                    match[0].length
                );
            }
        });
        const matchedGlyphsByClass = new Map<string, string[]>();
        const getMatchedGlyphsForClass = (className: string): string[] => {
            const cached = matchedGlyphsByClass.get(className);
            if (cached !== undefined) return cached;
            const allGlyphs = this.getAllGlyphsInClass(className);
            const matched = Array.from(allGlyphs).filter((glyph) => {
                const glyphLower = glyph.toLowerCase();
                return this.searchTerms.every((term) =>
                    glyphLower.includes(term)
                );
            });
            matchedGlyphsByClass.set(className, matched);
            return matched;
        };
        // Also highlight class names that contain matching glyphs
        this.classGlyphMembers.forEach((_members, className) => {
            if (getMatchedGlyphsForClass(className).length === 0) return;
            // Highlight class name references (@ClassName)
            const classRefPattern = new RegExp(
                '@' + className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
                'g'
            );
            let match;
            while ((match = classRefPattern.exec(content)) !== null) {
                this.addSearchHighlightRange(
                    Range,
                    match.index,
                    match[0].length
                );
            }
        });
        // Highlight individual glyph names within class definitions
        const classDefPattern = /@(\w+)\s*=\s*\[([\s\S]*?)\]/g;
        let classDefMatch;
        while ((classDefMatch = classDefPattern.exec(content)) !== null) {
            const className = classDefMatch[1];
            const classContent = classDefMatch[2];
            const classStartIndex =
                classDefMatch.index + classDefMatch[0].indexOf('[') + 1;
            const matchingGlyphs = getMatchedGlyphsForClass(className);
            if (matchingGlyphs.length > 0) {
                // Highlight each matching glyph within the class definition
                matchingGlyphs.forEach((glyph) => {
                    const glyphPattern = new RegExp(
                        '(?:(?<=\\s)|(?<=\\[))' +
                            glyph.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
                            '(?:(?=\\s)|(?=\\]))',
                        'g'
                    );
                    let glyphMatch;
                    while (
                        (glyphMatch = glyphPattern.exec(classContent)) !== null
                    ) {
                        this.addSearchHighlightRange(
                            Range,
                            classStartIndex + glyphMatch.index,
                            glyphMatch[0].length
                        );
                    }
                });
            }
        }
    }
    private clearFeatureErrorMarker() {
        if (
            !this.featuresEditor ||
            (this.featureErrorMarkerId === null &&
                this.featureErrorTextMarkerId === null)
        )
            return;
        if (this.featureErrorMarkerId !== null) {
            try {
                this.featuresEditor.session.removeMarker(
                    this.featureErrorMarkerId
                );
            } catch (e) {
                console.warn(
                    '[FontInfo] Failed to remove feature error line marker:',
                    e
                );
            }
        }
        if (this.featureErrorTextMarkerId !== null) {
            try {
                this.featuresEditor.session.removeMarker(
                    this.featureErrorTextMarkerId
                );
            } catch (e) {
                console.warn(
                    '[FontInfo] Failed to remove feature error text marker:',
                    e
                );
            }
        }
        this.featureErrorMarkerId = null;
        this.featureErrorTextMarkerId = null;
        this.clearFeatureErrorLineWidget();
    }
    private isFeatureErrorTarget(
        type: FeatureItemType,
        key: string | number
    ): boolean {
        return (
            !!this.featureErrorTarget &&
            this.featureErrorTarget.type === type &&
            this.featureErrorTarget.key === key
        );
    }
    private utf8ByteLength(text: string): number {
        return new TextEncoder().encode(text).length;
    }
    private utf8ByteOffsetToCodeUnitIndex(
        text: string,
        byteOffset: number
    ): number {
        if (byteOffset <= 0) return 0;
        let byteCount = 0;
        let codeUnitIndex = 0;
        for (const char of text) {
            const charByteLen = this.utf8ByteLength(char);
            if (byteCount + charByteLen > byteOffset) break;
            byteCount += charByteLen;
            codeUnitIndex += char.length;
        }
        return codeUnitIndex;
    }
    private buildFeatureSourceBlocks(): FeatureSourceBlock[] {
        const font = window.currentFontModel;
        if (!font?.features) return [];
        const blocks: FeatureSourceBlock[] = [];
        let byteCursor = 0;
        let codeUnitCursor = 0;
        const pushBlock = (
            type: FeatureSourceBlock['type'],
            key: string | number,
            prefix: string,
            code: string,
            suffix: string
        ) => {
            const blockText = `${prefix}${code}${suffix}`;
            const blockByteLen = this.utf8ByteLength(blockText);
            const blockCodeUnitLen = blockText.length;
            blocks.push({
                type,
                key,
                code,
                globalByteStart: byteCursor,
                globalByteEnd: byteCursor + blockByteLen,
                codeByteStart: this.utf8ByteLength(prefix),
                globalCodeUnitStart: codeUnitCursor,
                globalCodeUnitEnd: codeUnitCursor + blockCodeUnitLen,
                codeUnitStart: prefix.length
            });
            byteCursor += blockByteLen;
            codeUnitCursor += blockCodeUnitLen;
        };
        Object.entries(font.features.classes || {}).forEach(
            ([className, codeData]) => {
                pushBlock(
                    'class',
                    className,
                    `@${className} = [`,
                    codeData?.code || '',
                    '];\n'
                );
            }
        );
        Object.entries(font.features.prefixes || {}).forEach(
            ([prefixName, codeData]) => {
                const header =
                    prefixName !== 'anonymous'
                        ? `# Prefix: ${prefixName}\n`
                        : '';
                pushBlock(
                    'prefix',
                    prefixName,
                    header,
                    codeData?.code || '',
                    '\n'
                );
            }
        );
        (font.features.features || []).forEach(
            ([featureTag, codeData], featureIndex) => {
                pushBlock(
                    'feature',
                    featureIndex,
                    `feature ${featureTag} {\n`,
                    codeData?.code || '',
                    `\n} ${featureTag};\n`
                );
            }
        );
        return blocks;
    }
    private addFeatureErrorIcon(item: HTMLElement, message: string) {
        const existingIcon = item.querySelector('.feature-error-icon');
        if (existingIcon) existingIcon.remove();
        const errorIcon = createEl(
            'span',
            'material-symbols-outlined feature-error-icon',
            'warning'
        );
        errorIcon.title = message || 'Feature compilation error';
        (item.querySelector('.feature-item-icons') ?? item).appendChild(
            errorIcon
        );
    }
    private refreshFeatureErrorIconInSidebar() {
        const allItems = [
            ...this.prefixListItems.values(),
            ...this.featureListItems.values(),
            ...this.classListItems.values()
        ];
        allItems.forEach((item) => {
            const icon = item.querySelector('.feature-error-icon');
            if (icon) icon.remove();
        });
        if (!this.featureErrorTarget) return;
        const targetElement =
            this.featureErrorTarget.type === 'prefix'
                ? this.prefixListItems.get(
                      this.featureErrorTarget.key as string
                  )
                : this.featureErrorTarget.type === 'class'
                  ? this.classListItems.get(
                        this.featureErrorTarget.key as string
                    )
                  : this.featureListItems.get(
                        this.featureErrorTarget.key as number
                    );
        if (targetElement) {
            this.addFeatureErrorIcon(
                targetElement,
                this.featureErrorTarget.message
            );
        }
    }
    private setFeatureErrorLineWidget(row: number, text: string) {
        if (!this.featuresEditor) return;
        const LineWidgets = this.getAceLineWidgetsCtor();
        if (!LineWidgets) {
            console.warn('[FontInfo] Ace ext/line_widgets not available');
            return;
        }
        const session = this.featuresEditor.session;
        if (!session.widgetManager) {
            session.widgetManager = new LineWidgets(session);
            session.widgetManager.attach(this.featuresEditor);
        }
        this.clearFeatureErrorLineWidget();
        const node = createEl('div', 'feature-error-line-widget', text);
        this.featureErrorLineWidget = {
            row,
            el: node,
            fixedWidth: true,
            coverGutter: false
        };
        session.widgetManager.addLineWidget(this.featureErrorLineWidget);
        this.refreshFeatureErrorLineWidgetLayout();
    }
    private refreshFeatureErrorLineWidgetLayout() {
        if (!this.featuresEditor || !this.featureErrorLineWidget?.el) return;
        const scroller = this.featuresEditor.renderer?.scroller as
            HTMLElement | undefined;
        const manager = this.featuresEditor.session?.widgetManager;
        if (!scroller || !manager) return;
        const horizontalPadding = 36;
        const maxWidth = Math.max(
            120,
            scroller.clientWidth - horizontalPadding
        );
        const widgetEl = this.featureErrorLineWidget.el as HTMLElement;
        widgetEl.style.width = `${maxWidth}px`;
        if (typeof manager.onWidgetChanged === 'function')
            manager.onWidgetChanged(this.featureErrorLineWidget);
    }
    private getAceLineWidgetsCtor(): any {
        if (this.aceLineWidgetsCtor) return this.aceLineWidgetsCtor;
        const moduleIds = ['ace/line_widgets', 'ace/ext/line_widgets'];
        for (const moduleId of moduleIds) {
            try {
                const module = window.ace?.require?.(moduleId);
                if (module?.LineWidgets) {
                    this.aceLineWidgetsCtor = module.LineWidgets;
                    return this.aceLineWidgetsCtor;
                }
            } catch {
                // Try next module id
            }
        }
        return null;
    }
    private clearFeatureErrorLineWidget() {
        if (!this.featuresEditor || !this.featureErrorLineWidget) {
            this.featureErrorLineWidget = null;
            return;
        }
        const session = this.featuresEditor.session;
        if (!session?.widgetManager) {
            this.featureErrorLineWidget = null;
            return;
        }
        try {
            session.widgetManager.removeLineWidget(this.featureErrorLineWidget);
        } catch (e) {
            console.warn(
                '[FontInfo] Failed to remove feature error widget:',
                e
            );
        }
        this.featureErrorLineWidget = null;
    }
    clearFeatureErrorHighlight() {
        this.clearFeatureErrorMarker();
        this.featureErrorTarget = null;
        this.featureErrorIssue = null;
        this.refreshFeatureErrorIconInSidebar();
    }
    getFeatureCompilationErrorLocation(
        errorInput: unknown
    ): FeatureErrorLocation | null {
        const details = this.getFeatureCompilationErrorDetails(errorInput);
        if (!details || !details.type) return null;
        return {
            type: details.type,
            label: details.label
        };
    }
    getFeatureCompilationErrorDetails(errorInput: unknown): {
        type: 'prefix' | 'class' | 'feature' | null;
        label: string;
        message: string;
    } | null {
        const issue = this.extractFeatureSpanIssue(errorInput);
        if (!issue) return null;
        const resolved = this.resolveFeatureSpanTarget(
            issue.start,
            issue.end,
            issue.message
        );
        const target = resolved?.target || null;
        if (!target) {
            return {
                type: null,
                label: 'feature code',
                message: issue.message
            };
        }
        return {
            type: target.type,
            label: this.getFeatureTargetLabel(target.type, target.key),
            message: issue.message
        };
    }
    showFeatureCompilationError(errorInput: unknown) {
        const issue = this.extractFeatureSpanIssue(errorInput);
        if (!issue) {
            this.clearFeatureErrorHighlight();
            return;
        }
        const resolved = this.resolveFeatureSpanTarget(
            issue.start,
            issue.end,
            issue.message
        );
        const target = resolved?.target || null;
        if (!target) {
            this.featureErrorIssue = issue;
            this.featureErrorTarget = null;
            this.clearFeatureErrorMarker();
            this.refreshFeatureErrorIconInSidebar();
            return;
        }
        issue.start = resolved!.normalizedStart;
        issue.end = resolved!.normalizedEnd;
        issue.coordinateMode = resolved!.coordinateMode;
        this.featureErrorTarget = {
            type: target.type,
            key: target.key,
            message: `${issue.category}: ${issue.message}`
        };
        this.featureErrorIssue = issue;
        this.refreshFeatureErrorIconInSidebar();
        this.ensureFeaturesEditorInitialized();
        if (window.currentFontModel && this.isTabStale('features')) {
            this.loadAllLists();
            this.markTabFresh('features');
        }
        this.updateFeatureErrorDisplayForSelection();
        console.log(
            '[FontInfo] Feature compilation span resolved:',
            issue,
            '->',
            target
        );
    }
    private resolveCurrentFeatureErrorSpan() {
        if (!this.featureErrorIssue) return null;
        return this.resolveFeatureSpanTarget(
            this.featureErrorIssue.start,
            this.featureErrorIssue.end,
            this.featureErrorIssue.message
        );
    }
    /** Show a line of feature or prefix code; `line` counts from zero. */
    openFeatureCodeLine(
        item:
            { type: 'feature'; key: number } | { type: 'prefix'; key: string },
        line: number
    ) {
        window.focusView?.('view-fontinfo');
        this.switchTab('features');
        this.selectItem(item.type, item.key, true);
        // Lines count from one here; the cursor marks the rule.
        this.featuresEditor?.gotoLine?.(line + 1, 0, false);
        this.featuresEditor?.focus?.();
    }
    openFeatureCompilationError(errorInput: unknown) {
        this.showFeatureCompilationError(errorInput);
        if (!this.featureErrorIssue || !this.featureErrorTarget) return;
        if (typeof window.focusView === 'function')
            window.focusView('view-fontinfo');
        this.switchTab('features');
        this.selectItem(
            this.featureErrorTarget.type,
            this.featureErrorTarget.key,
            true
        );
        const resolved = this.resolveCurrentFeatureErrorSpan();
        const target = resolved?.target || null;
        if (!target || !this.featuresEditor) return;
        const coordinateMode =
            this.featureErrorIssue.coordinateMode ||
            resolved?.coordinateMode ||
            'byte';
        const localCodeUnitStartIndex = this.resolveLocalFeatureCodeUnitIndex(
            target,
            this.featureErrorIssue.start,
            coordinateMode
        );
        const row = this.featuresEditor.session.doc.indexToPosition(
            localCodeUnitStartIndex
        ).row;
        if (typeof this.featuresEditor.scrollToLine === 'function')
            this.featuresEditor.scrollToLine(row, true, true);
    }
    private updateFeatureErrorDisplayForSelection() {
        if (
            !this.featuresEditor ||
            this._featureCodeEdit.kind === 'unselected' ||
            !this.featureErrorIssue ||
            !this.featureErrorTarget ||
            this._featureCodeEdit.item.type !== this.featureErrorTarget.type ||
            this._featureCodeEdit.item.key !== this.featureErrorTarget.key
        ) {
            this.clearFeatureErrorMarker();
            return;
        }
        const resolved = this.resolveCurrentFeatureErrorSpan();
        const target = resolved?.target || null;
        if (!target) {
            this.clearFeatureErrorMarker();
            return;
        }
        this.featureErrorIssue.coordinateMode =
            this.featureErrorIssue.coordinateMode || resolved!.coordinateMode;
        this.renderFeatureErrorInEditor(this.featureErrorIssue, target);
    }
    private resolveLocalFeatureCodeUnitIndex(
        target: {
            globalByteStart: number;
            codeByteStart: number;
            globalCodeUnitStart: number;
            codeUnitStart: number;
            code: string;
        },
        globalOffset: number,
        coordinateMode: 'byte' | 'codeUnit'
    ): number {
        if (coordinateMode === 'codeUnit') {
            return Math.max(
                0,
                Math.min(
                    target.code.length,
                    globalOffset -
                        (target.globalCodeUnitStart + target.codeUnitStart)
                )
            );
        }
        return this.utf8ByteOffsetToCodeUnitIndex(
            target.code,
            Math.max(
                0,
                Math.min(
                    this.utf8ByteLength(target.code),
                    globalOffset -
                        (target.globalByteStart + target.codeByteStart)
                )
            )
        );
    }
    private renderFeatureErrorInEditor(
        issue: FeatureErrorSpanIssue,
        target: {
            type: 'prefix' | 'class' | 'feature';
            key: string | number;
            globalByteStart: number;
            codeByteStart: number;
            globalCodeUnitStart: number;
            codeUnitStart: number;
            code: string;
        }
    ) {
        if (!this.featuresEditor) return;
        const coordinateMode = issue.coordinateMode || 'byte';
        const localCodeUnitStartIndex = this.resolveLocalFeatureCodeUnitIndex(
            target,
            issue.start,
            coordinateMode
        );
        let localCodeUnitEndIndex = this.resolveLocalFeatureCodeUnitIndex(
            target,
            issue.end,
            coordinateMode
        );
        if (localCodeUnitEndIndex <= localCodeUnitStartIndex) {
            localCodeUnitEndIndex = Math.min(
                target.code.length,
                localCodeUnitStartIndex + 1
            );
        }
        const startPos = this.featuresEditor.session.doc.indexToPosition(
            localCodeUnitStartIndex
        );
        const endPos = this.featuresEditor.session.doc.indexToPosition(
            localCodeUnitEndIndex
        );
        const row = startPos.row;
        const Range = window.ace.require('ace/range').Range;
        this.clearFeatureErrorMarker();
        this.featureErrorMarkerId = this.featuresEditor.session.addMarker(
            new Range(row, 0, row, 1),
            'ace_feature_error_line',
            'fullLine'
        );
        this.featureErrorTextMarkerId = this.featuresEditor.session.addMarker(
            new Range(startPos.row, startPos.column, endPos.row, endPos.column),
            'ace_feature_error_text',
            'text'
        );
        this.setFeatureErrorLineWidget(
            row,
            `${issue.category}: ${issue.message}`
        );
    }
    private extractFeatureSpanIssue(
        errorInput: unknown
    ): FeatureErrorSpanIssue | null {
        const issue = extractPrimaryFeatureIssue(errorInput);
        if (!issue || issue.start === undefined || issue.end === undefined)
            return null;
        return {
            start: issue.start,
            end: issue.end,
            message: issue.message,
            category: issue.category
        };
    }
    private findFeatureItemFromGlobalSpan(
        start: number,
        end: number,
        coordinateMode: 'byte' | 'codeUnit' = 'byte'
    ): {
        type: 'prefix' | 'class' | 'feature';
        key: string | number;
        globalByteStart: number;
        globalByteEnd: number;
        codeByteStart: number;
        globalCodeUnitStart: number;
        globalCodeUnitEnd: number;
        codeUnitStart: number;
        code: string;
    } | null {
        const blocks = this.buildFeatureSourceBlocks();
        if (!blocks.length) return null;
        const endInclusive = Math.max(start, end - 1);
        const matching =
            blocks.find(
                (block) =>
                    start >=
                        (coordinateMode === 'byte'
                            ? block.globalByteStart
                            : block.globalCodeUnitStart) &&
                    start <
                        (coordinateMode === 'byte'
                            ? block.globalByteEnd
                            : block.globalCodeUnitEnd)
            ) ||
            blocks.find(
                (block) =>
                    endInclusive >=
                        (coordinateMode === 'byte'
                            ? block.globalByteStart
                            : block.globalCodeUnitStart) &&
                    endInclusive <
                        (coordinateMode === 'byte'
                            ? block.globalByteEnd
                            : block.globalCodeUnitEnd)
            );
        if (!matching) return null;
        return {
            type: matching.type,
            key: matching.key,
            globalByteStart: matching.globalByteStart,
            globalByteEnd: matching.globalByteEnd,
            codeByteStart: matching.codeByteStart,
            globalCodeUnitStart: matching.globalCodeUnitStart,
            globalCodeUnitEnd: matching.globalCodeUnitEnd,
            codeUnitStart: matching.codeUnitStart,
            code: matching.code
        };
    }
    private resolveFeatureSpanTarget(
        start: number,
        end: number,
        _issueMessage?: string
    ): ResolvedFeatureSpanTarget | null {
        const normalizedStart = Math.max(0, start);
        const normalizedEnd = Math.max(normalizedStart, end);
        const candidates: Array<{
            start: number;
            end: number;
            coordinateMode: 'byte' | 'codeUnit';
        }> = [
            {
                start: normalizedStart,
                end: normalizedEnd,
                coordinateMode: 'byte'
            },
            {
                start: Math.max(0, normalizedStart - 1),
                end: Math.max(0, normalizedEnd - 1),
                coordinateMode: 'byte'
            },
            {
                start: normalizedStart,
                end: normalizedEnd,
                coordinateMode: 'codeUnit'
            },
            {
                start: Math.max(0, normalizedStart - 1),
                end: Math.max(0, normalizedEnd - 1),
                coordinateMode: 'codeUnit'
            }
        ];
        for (const candidate of candidates) {
            const target = this.findFeatureItemFromGlobalSpan(
                candidate.start,
                candidate.end,
                candidate.coordinateMode
            );
            if (target) {
                return {
                    target,
                    coordinateMode: candidate.coordinateMode,
                    normalizedStart: candidate.start,
                    normalizedEnd: candidate.end
                };
            }
        }
        return null;
    }
    private getFeatureTargetLabel(
        type: 'prefix' | 'class' | 'feature',
        key: string | number
    ): string {
        if (type === 'feature') {
            const font = window.currentFontModel;
            const features = font?.features?.features || [];
            const featureEntry =
                typeof key === 'number' ? features[key] : undefined;
            const featureTag = featureEntry?.[0];
            if (!featureTag) return `#${String(key)}`;
            const occurrence =
                typeof key === 'number'
                    ? features
                          .slice(0, key + 1)
                          .filter(([tag]) => tag === featureTag).length
                    : 1;
            return occurrence > 1 ? `${featureTag} #${occurrence}` : featureTag;
        }
        return String(key);
    }
    getHistoryScopeTarget(): FeatureHistoryScopeTarget | null {
        if (!this.isViewActive() || this.currentTab !== 'features') return null;
        if (this._featureCodeEdit.kind === 'unselected') return null;
        const { type, key } = this._featureCodeEdit.item;
        if (type === 'prefix' && typeof key === 'string') {
            return {
                type,
                key: `prefix:${key}`,
                label: key
            };
        }
        if (type === 'class' && typeof key === 'string') {
            return {
                type,
                key: `class:${key}`,
                label: key
            };
        }
        if (type === 'feature' && typeof key === 'number') {
            const font = window.currentFontModel;
            const features = font?.features?.features || [];
            const featureEntry = features[key];
            const tag = featureEntry?.[0];
            if (!tag) {
                return {
                    type,
                    key: `feature-index:${key}`,
                    label: `#${key + 1}`
                };
            }
            const occurrence = features
                .slice(0, key + 1)
                .filter(([featureTag]) => featureTag === tag).length;
            return {
                type,
                key: `feature:${tag}:${occurrence}`,
                label: occurrence > 1 ? `${tag} #${occurrence}` : String(tag)
            };
        }
        return null;
    }
    private notifyHistoryScopeChange() {
        window.dispatchEvent(new CustomEvent('featureHistoryContextChanged'));
    }
    private createTabContainer(
        id: string,
        overflow: 'auto' | 'hidden',
        fields?: { id?: string; className: string }
    ): { tab: HTMLElement; fields: HTMLElement | null } {
        const tab = document.createElement('div');
        tab.id = id;
        tab.style.display = 'none';
        tab.style.height = '100%';
        tab.style.overflow = overflow;
        if (!fields) return { tab, fields: null };
        const fieldsEl = createEl('div', fields.className);
        if (fields.id) fieldsEl.id = fields.id;
        tab.appendChild(fieldsEl);
        return { tab, fields: fieldsEl };
    }
    private createContentContainers(viewContent: HTMLElement) {
        const makeFieldsTab = (
            id: string,
            overflow: 'auto' | 'hidden',
            className: string,
            fieldsId?: string
        ) =>
            this.createTabContainer(id, overflow, {
                ...(fieldsId ? { id: fieldsId } : {}),
                className
            });
        ({ tab: this.generalTab, fields: this.generalFieldsContainer } =
            makeFieldsTab(
                'fontinfo-general-content',
                'auto',
                'fontinfo-names-fields',
                'fontinfo-general-fields'
            ));
        // Store existing content as Names tab
        this.namesTab = this.createTabContainer(
            'fontinfo-names-content',
            'auto'
        ).tab;
        while (viewContent.firstChild)
            this.namesTab.appendChild(viewContent.firstChild);
        this.namesFieldsContainer = createEl('div', 'fontinfo-names-fields');
        this.namesFieldsContainer.id = 'fontinfo-names-fields';
        this.namesTab.appendChild(this.namesFieldsContainer);
        ({ tab: this.stationsTab, fields: this.stationsFieldsContainer } =
            makeFieldsTab(
                'fontinfo-stations-content',
                'hidden',
                'fontinfo-records-pane',
                'fontinfo-stations-fields'
            ));
        ({ tab: this.instancesTab, fields: this.instancesFieldsContainer } =
            makeFieldsTab(
                'fontinfo-instances-content',
                'hidden',
                'fontinfo-records-pane',
                'fontinfo-instances-fields'
            ));
        ({ tab: this.axesTab, fields: this.axesFieldsContainer } =
            makeFieldsTab(
                'fontinfo-axes-content',
                'hidden',
                'fontinfo-records-pane',
                'fontinfo-axes-fields'
            ));
        ({
            tab: this.customOTValuesTab,
            fields: this.customOTValuesFieldsContainer
        } = makeFieldsTab(
            'fontinfo-custom-ot-values-content',
            'auto',
            'fontinfo-names-fields',
            'fontinfo-custom-ot-values-fields'
        ));
        // Create Features tab
        this.featuresTab = this.createTabContainer(
            'fontinfo-features-content',
            'hidden'
        ).tab;
        this.featuresTab.innerHTML = `
            <div class="features-container">
                <div class="features-sidebar view-sidebar view-sidebar-left">
                    <label class="feature-auto-checkbox feature-manage-checkbox" title="When on, features marked automatic are generated and kept up to date by Counterpunch. When off, Counterpunch does not touch features after glyph operations.">
                        <input type="checkbox" id="feature-manage-checkbox" />
                        <span>Counterpunch manages automatic features</span>
                    </label>
                    <div class="sidebar-section-title" id="plugin-settings-heading">Settings</div>
                    <div class="features-list sidebar-list" id="plugin-settings-list"></div>
                    ${featuresSectionHeaderHtml('Prefixes', 'prefix')}
                    <div class="features-list sidebar-list" id="prefixes-list"></div>
                    ${featuresSectionHeaderHtml('Classes', 'class')}
                    <div class="features-list sidebar-list" id="classes-list"></div>
                    ${featuresSectionHeaderHtml('Features', 'feature')}
                    <div class="features-list sidebar-list" id="features-list"></div>
                </div>
                <div class="features-editor-container">
                    <div class="glyph-filter-legend feature-editor-header">
                        <button type="button" class="feature-source-summary" id="feature-source-summary" hidden></button>
                        <div class="feature-header-notice" id="feature-tag-issue" hidden>
                            <span class="feature-header-notice-text"></span>
                            <button type="button" class="dialog-button" id="feature-tag-issue-rename">Rename…</button>
                        </div>
                        <div class="feature-header-notice" id="feature-automatic-notice" hidden>
                            <span class="feature-header-notice-text"></span>
                            <button type="button" class="dialog-button" id="feature-keep-code-button">Keep my code</button>
                        </div>
                        <div class="feature-editor-header-actions">
                            <button type="button" class="dialog-button feature-regenerate-button" id="feature-regenerate-button" hidden>Regenerate</button>
                            <label class="feature-auto-checkbox" id="feature-automatic-label">
                                <input type="checkbox" id="feature-automatic-checkbox" />
                                <span>Automatically Generated</span>
                            </label>
                        </div>
                    </div>
                    <div class="features-editor" id="features-editor"></div>
                    <div class="plugin-settings-form" id="plugin-settings-form"></div>
                </div>
            </div>
        `;
        const compileFilters = this.createTabContainer(
            'fontinfo-compile-filters-content',
            'auto',
            { className: 'fontinfo-names-fields' }
        );
        this.compileFiltersTab = compileFilters.tab;
        this.compileFiltersFieldsContainer = compileFilters.fields;
        viewContent.append(
            this.generalTab,
            this.namesTab,
            this.stationsTab,
            this.instancesTab,
            this.axesTab,
            this.customOTValuesTab,
            this.featuresTab,
            this.compileFiltersTab
        );
        // Set up automatic checkbox handler
        const autoCheckbox = this.featuresTab.querySelector(
            '#feature-automatic-checkbox'
        ) as HTMLInputElement;
        if (autoCheckbox) {
            autoCheckbox.addEventListener('change', () =>
                this.onAutomaticCheckboxChanged()
            );
        }
        this.featuresTab
            .querySelector('#feature-manage-checkbox')
            ?.addEventListener('change', (event) =>
                this.onManageFeaturesChanged(event.target as HTMLInputElement)
            );
        this.featuresTab
            .querySelector('#feature-regenerate-button')
            ?.addEventListener('click', () => {
                const stamp = this.selectedGeneratorStamp();
                if (stamp)
                    void featureGeneratorEngine.regenerate(stamp.generator);
            });
        this.initFeatureSourcePopup();
        this.initFeatureContextMenu();
        this.initFeatureStructureControls();
    }
    private initializeFeaturesEditor() {
        if (!window.ace) {
            console.error('Ace Editor not loaded');
            return;
        }
        const editorContainer = document.getElementById('features-editor');
        if (!editorContainer) {
            console.error('Features editor container not found');
            return;
        }
        // Create Ace editor
        this.featuresEditor = window.ace.edit('features-editor');
        window.ace.require('ace/ext/language_tools');
        // Set theme based on current theme preference
        const savedTheme = localStorage.getItem('preferredTheme') || 'auto';
        const isLight =
            savedTheme === 'light' ||
            (savedTheme === 'auto' &&
                !window.matchMedia('(prefers-color-scheme: dark)').matches);
        this.featuresEditor.setTheme(
            isLight ? 'ace/theme/tomorrow' : 'ace/theme/tomorrow_night'
        );
        // Set FEA mode with error handling
        try {
            this.featuresEditor.session.setMode('ace/mode/fea');
            console.log('[FontInfo] FEA mode loaded successfully');
        } catch (e) {
            console.error('[FontInfo] Failed to load FEA mode:', e);
            // Fallback to text mode
            this.featuresEditor.session.setMode('ace/mode/text');
        }
        this.featuresEditor.setOptions({
            fontSize: '12px',
            fontFamily: "'IBM Plex Mono', monospace",
            showPrintMargin: false,
            highlightActiveLine: true,
            enableBasicAutocompletion: false,
            enableLiveAutocompletion: false,
            showGutter: true,
            showLineNumbers: true,
            wrap: true
        });
        // Enable indented soft wrap on the session (must be set on session, not editor)
        this.featuresEditor.session.setOption('indentedSoftWrap', true);
        // Set up change handler
        // Read-only until an item that is not automatic is selected.
        this.setFeatureEditorEditable(false);
        this.featuresEditor.on('change', () => this.onFeatureCodeChanged());
        this.featuresEditor.on('blur', () => this.commitFeatureCodeChanges());
        this.featuresEditor.commands.addCommand({
            name: 'commitFeatureCodeChanges',
            bindKey: { win: 'Ctrl-Enter', mac: 'Command-Enter' },
            exec: () => {
                this.commitFeatureCodeChanges();
            }
        });
        // Font history owns Cmd+Z / Cmd+Shift+Z; Ace text undo is Cmd+Alt+Z.
        this.featuresEditor.commands.addCommand({
            name: 'undo',
            bindKey: { win: 'Ctrl-Alt-Z', mac: 'Command-Alt-Z' },
            exec: 'undo',
            readOnly: true
        });
        this.featuresEditor.commands.addCommand({
            name: 'redo',
            bindKey: {
                win: 'Ctrl-Alt-Shift-Z|Ctrl-Shift-Y',
                mac: 'Command-Alt-Shift-Z|Command-Shift-Y'
            },
            exec: 'redo',
            readOnly: true
        });
        this.featuresEditor.commands.addCommand({
            name: 'fontHistoryUndoPassthrough',
            bindKey: { win: 'Ctrl-Z', mac: 'Command-Z' },
            exec: () => false,
            readOnly: true,
            passEvent: true
        });
        this.featuresEditor.commands.addCommand({
            name: 'fontHistoryRedoPassthrough',
            bindKey: { win: 'Ctrl-Shift-Z', mac: 'Command-Shift-Z' },
            exec: () => false,
            readOnly: true,
            passEvent: true
        });
        this.featuresEditor.renderer.on('afterRender', () => {
            this.refreshFeatureErrorLineWidgetLayout();
        });
        console.log('[FontInfo] Features editor initialized');
    }
    private switchTab(tab: FontInfoTab) {
        this.currentTab = tab;
        this.notifyHistoryScopeChange();
        setFontInfoSection(tab);
        this.refreshSectionPicker();
        // Show/hide content
        this.cancelPendingModelSyncRefresh();
        for (const [tabId, tabEl] of Object.entries(this.getTabElements())) {
            if (tabEl) tabEl.style.display = tabId === tab ? 'block' : 'none';
        }
        if (tab === 'features') {
            // Initialize editor lazily on first show
            this.ensureFeaturesEditorInitialized();
            // Load font data if available and not already loaded
            if (window.currentFontModel && this.isTabStale('features')) {
                console.log('[FontInfo] Loading features lists (switchTab)');
                this.refreshVisibleFeatureContent();
            }
        } else {
            if (window.currentFontModel) {
                if (tab === 'compile_filters')
                    void this.renderCompileFiltersContent();
                else if (this.isTabStale(tab)) this.refreshVisibleTab(tab);
            }
            // Clear search terms and reset visibility
            if (this.searchTerms.length > 0) {
                this.searchTerms = [];
                if (this.searchInput) this.searchInput.value = '';
                // Reset all items to visible
                this.applyFeaturesSearch();
            }
        }
        console.log(`[FontInfo] Switched to ${tab} tab`);
    }
    private onFontLoaded() {
        console.log(
            `[FontInfo] Font loaded event, current tab: ${this.currentTab}`
        );
        // Reset font data loaded state for new font
        this.setAllTabsSyncState('unloaded');
        this.markFeatureCodeClean();
        this.pendingGeneratedFeatureReveal = false;
        this.cancelPendingModelSyncRefresh();
        this.clearFeatureCodeCommitDebounce();
        // Clear Ace feature editor + selection so a new/empty font does not
        // keep showing the previous font's feature code via selectedFeatureTag.
        this.clearEditor();
        this.namesFieldEditors.clear();
        this.prefixListItems.clear();
        this.classListItems.clear();
        this.featureListItems.clear();
        this.selectedStationIndex = 0;
        this.selectedInstanceIndex = 0;
        this.selectedAxisIndex = 0;
        this.selectedStationIndices = new Set([0]);
        this.selectedInstanceIndices = new Set([0]);
        this.selectedAxisIndices = new Set([0]);
        if (
            this.currentTab === 'general' ||
            this.currentTab === 'names' ||
            this.currentTab === 'masters' ||
            this.currentTab === 'instances' ||
            this.currentTab === 'axes' ||
            this.currentTab === 'custom_ot_values' ||
            this.currentTab === 'compile_filters'
        )
            this.scheduleVisibleTabRefresh(this.currentTab, { force: true });
        if ((this.currentTab as string) === 'skills') {
            this.loadPluginSettingsList();
            if (this.pluginSettingsOpenId)
                this.showPluginSettings(this.pluginSettingsOpenId);
        }
        // Load features data if we're on the features tab
        if (this.currentTab === 'features') {
            console.log('[FontInfo] Loading features lists (onFontLoaded)');
            // Ensure editor is initialized before loading data
            this.ensureFeaturesEditorInitialized();
            // Defer to ensure font model is fully available and DOM is ready
            const rafId = requestAnimationFrame(() => {
                this.tabRefreshSchedule = { kind: 'idle' };
                if (window.currentFontModel) {
                    this.loadAllLists();
                    this.markTabFresh('features');
                    // A new font has no stored composition setting. Re-render
                    // the open form so the radio returns to its default.
                    if (this.pluginSettingsOpenId)
                        this.showPluginSettings(this.pluginSettingsOpenId);
                }
            });
            this.tabRefreshSchedule = {
                kind: 'scheduled',
                tab: 'features',
                force: false,
                rafId
            };
        }
    }
    private cancelPendingModelSyncRefresh(): void {
        if (this.tabRefreshSchedule.kind === 'scheduled') {
            cancelAnimationFrame(this.tabRefreshSchedule.rafId);
            this.tabRefreshSchedule = { kind: 'idle' };
        }
    }
    private scheduleVisibleTabRefresh(
        tab: string,
        options: { force?: boolean } = {}
    ): void {
        const force = Boolean(options.force);
        if (this.tabRefreshSchedule.kind === 'scheduled') {
            if (this.tabRefreshSchedule.tab === tab) {
                if (force) this.tabRefreshSchedule.force = true;
                return;
            }
            this.cancelPendingModelSyncRefresh();
        }
        const rafId = requestAnimationFrame(() => {
            if (this.tabRefreshSchedule.kind !== 'scheduled') return;
            const { tab: scheduledTab, force: scheduledForce } =
                this.tabRefreshSchedule;
            this.tabRefreshSchedule = { kind: 'idle' };
            if (!scheduledTab || this.currentTab !== scheduledTab) return;
            if (scheduledTab === 'compile_filters') {
                void this.reloadCompileFiltersIfVisible();
                return;
            }
            if (scheduledTab === 'features') {
                this.refreshVisibleFeatureContent();
                return;
            }
            if (scheduledForce) {
                if (scheduledTab === 'masters') {
                    this.forceRefreshVisibleStationsContent();
                    return;
                }
                if (scheduledTab === 'axes') {
                    this.forceRefreshVisibleAxesContent();
                    return;
                }
            }
            this.refreshVisibleTab(scheduledTab, { force: scheduledForce });
        });
        this.tabRefreshSchedule = {
            kind: 'scheduled',
            tab,
            force,
            rafId
        };
    }
    private getRefreshableTabConfig(tab: string): {
        tab: Exclude<FontInfoTab, 'compile_filters' | 'features'>;
        isEditing: () => boolean;
        render: () => void;
        hasStructureChanged?: () => boolean;
    } | null {
        switch (tab) {
            case 'general':
                return {
                    tab,
                    isEditing: () => this.isGeneralEditing(),
                    render: () => this.renderGeneralContent()
                };
            case 'names':
                return {
                    tab,
                    isEditing: () => this.isNamesEditing(),
                    render: () => this.renderNamesContent()
                };
            case 'masters':
                return {
                    tab,
                    isEditing: () =>
                        this.isEditableControlWithin(this.stationsTab),
                    render: () => this.renderStationsContent(),
                    hasStructureChanged: () =>
                        this.renderedStationListSignature !==
                        this.getRecordListStructureSignature(
                            window.currentFontModel?.stations,
                            'id'
                        )
                };
            case 'instances':
                return {
                    tab,
                    isEditing: () =>
                        this.isEditableControlWithin(this.instancesTab),
                    render: () => this.renderInstancesContent(),
                    hasStructureChanged: () =>
                        this.renderedInstanceListSignature !==
                        this.getRecordListStructureSignature(
                            window.currentFontModel?.instances,
                            'id'
                        )
                };
            case 'axes':
                return {
                    tab,
                    isEditing: () => this.isEditableControlWithin(this.axesTab),
                    render: () => this.renderAxesContent(),
                    hasStructureChanged: () =>
                        this.renderedAxisListSignature !==
                        this.getRecordListStructureSignature(
                            window.currentFontModel?.axes,
                            'tag'
                        )
                };
            case 'custom_ot_values':
                return {
                    tab,
                    isEditing: () =>
                        this.isEditableControlWithin(this.customOTValuesTab),
                    render: () => this.renderCustomOTValuesContent()
                };
            default:
                return null;
        }
    }
    private refreshVisibleTab(
        tab: string,
        options: { force?: boolean } = {}
    ): void {
        if (this.currentTab !== tab || !window.currentFontModel) return;
        const config = this.getRefreshableTabConfig(tab);
        if (!config) return;
        if (config.isEditing()) {
            if (!options.force) return;
            // Rendering removes the focused field. Commit it first, so that
            // the new fields show its value.
            (document.activeElement as HTMLElement | null)?.blur();
        }
        this.preserveFontInfoScrollPosition(config.render);
        this.markTabFresh(config.tab);
    }
    private pendingHiddenFontModelSync = false;
    private fontInfoVisibilityObserver: MutationObserver | null = null;
    private isFontInfoHidden(): boolean {
        if (typeof document === 'undefined') return false;
        const view = document.getElementById('view-fontinfo');
        if (!view) return false;
        return (
            view.classList.contains('collapsed-width') ||
            view.classList.contains('hidden') ||
            view.style.display === 'none'
        );
    }
    destroy(): void {
        this.fontInfoVisibilityObserver?.disconnect();
        this.fontInfoVisibilityObserver = null;
    }
    private onFontModelSynced(event?: Event) {
        const detail = (
            event as
                | CustomEvent<{
                      kerningOnly?: boolean;
                      drawingContentOnly?: boolean;
                  }>
                | undefined
        )?.detail;
        if (
            detail?.kerningOnly === true ||
            detail?.drawingContentOnly === true
        ) {
            return;
        }
        this.setAllTabsSyncState('pending-sync');
        if (this.isFontInfoHidden()) {
            this.pendingHiddenFontModelSync = true;
            return;
        }
        this.pendingHiddenFontModelSync = false;
        const tab = this.currentTab;
        const config = this.getRefreshableTabConfig(tab);
        if (config) {
            if (config.hasStructureChanged?.())
                this.scheduleVisibleTabRefresh(tab, { force: true });
            else if (!config.isEditing()) this.scheduleVisibleTabRefresh(tab);
            return;
        }
        if (tab === 'compile_filters') {
            this.scheduleVisibleTabRefresh(tab);
            return;
        }
        if (tab !== 'features') return;
        if (
            this.featuresEditor?.isFocused?.() &&
            this._featureCodeEdit.kind === 'dirty-debouncing'
        ) {
            this.loadFeaturesList({ preserveFeatureEditorDraft: true });
            return;
        }
        this.scheduleVisibleTabRefresh('features');
    }
    private isGeneralEditing(): boolean {
        return this.isEditableControlWithin(this.generalTab);
    }
    private isNamesEditing(): boolean {
        return Array.from(this.namesFieldEditors.values()).some((editor) =>
            editor.isEditing()
        );
    }
    private isEditableControlWithin(
        container: HTMLElement | null | undefined
    ): boolean {
        const activeElement = document.activeElement as HTMLElement | null;
        if (!container || !activeElement || !container.contains(activeElement))
            return false;
        return (
            activeElement instanceof HTMLInputElement ||
            activeElement instanceof HTMLTextAreaElement ||
            activeElement instanceof HTMLSelectElement ||
            activeElement.isContentEditable
        );
    }
    private forceRefreshVisibleStationsContent() {
        this.refreshVisibleTab('masters', { force: true });
    }
    private getTabElements(): Record<FontInfoTab, HTMLElement | null> {
        return {
            general: this.generalTab,
            names: this.namesTab,
            masters: this.stationsTab,
            instances: this.instancesTab,
            axes: this.axesTab,
            custom_ot_values: this.customOTValuesTab,
            features: this.featuresTab,
            compile_filters: this.compileFiltersTab
        };
    }
    private getCurrentTabScrollRoot(): HTMLElement | null {
        if (this.currentTab === 'features') return null;
        return this.getTabElements()[this.currentTab] ?? null;
    }
    private pendingScrollRestoreCancel = new WeakMap<HTMLElement, () => void>();
    /**
     * Snapshot scroll offsets for `scrollRoot` (plus its nested
     * `.fontinfo-records-detail` and `.fontinfo-records-list` panes) and return
     * a `restore()` callback that reapplies them across layout ticks while
     * cancelling any overlapping prior restore timers on the same root.
     */
    public captureScrollPosition(scrollRoot: HTMLElement | null): () => void {
        if (!scrollRoot) return () => {};
        const detailBefore = scrollRoot.querySelector<HTMLElement>(
            '.fontinfo-records-detail'
        );
        const listBefore = scrollRoot.querySelector<HTMLElement>(
            '.fontinfo-records-list'
        );
        const rootScrollTop = scrollRoot.scrollTop;
        const rootScrollLeft = scrollRoot.scrollLeft;
        const detailScrollTop = detailBefore?.scrollTop ?? null;
        const detailScrollLeft = detailBefore?.scrollLeft ?? null;
        const listScrollTop = listBefore?.scrollTop ?? null;
        const listScrollLeft = listBefore?.scrollLeft ?? null;
        return () => {
            this.pendingScrollRestoreCancel.get(scrollRoot)?.();
            let cancelled = false;
            const rafIds: number[] = [];
            const timeoutIds: number[] = [];
            const cancel = () => {
                cancelled = true;
                for (const id of rafIds) cancelAnimationFrame(id);
                for (const id of timeoutIds) clearTimeout(id);
                if (this.pendingScrollRestoreCancel.get(scrollRoot) === cancel)
                    this.pendingScrollRestoreCancel.delete(scrollRoot);
            };
            this.pendingScrollRestoreCancel.set(scrollRoot, cancel);
            const applyRestore = () => {
                if (cancelled) return;
                scrollRoot.scrollTop = rootScrollTop;
                scrollRoot.scrollLeft = rootScrollLeft;
                const detailAfter = scrollRoot.querySelector<HTMLElement>(
                    '.fontinfo-records-detail'
                );
                if (detailAfter) {
                    if (detailScrollTop !== null)
                        detailAfter.scrollTop = detailScrollTop;
                    if (detailScrollLeft !== null)
                        detailAfter.scrollLeft = detailScrollLeft;
                }
                const listAfter = scrollRoot.querySelector<HTMLElement>(
                    '.fontinfo-records-list'
                );
                if (listAfter) {
                    if (listScrollTop !== null)
                        listAfter.scrollTop = listScrollTop;
                    if (listScrollLeft !== null)
                        listAfter.scrollLeft = listScrollLeft;
                }
            };
            applyRestore();
            rafIds.push(requestAnimationFrame(applyRestore));
            rafIds.push(
                requestAnimationFrame(() => {
                    if (!cancelled)
                        rafIds.push(requestAnimationFrame(applyRestore));
                })
            );
            timeoutIds.push(window.setTimeout(applyRestore, 0));
            timeoutIds.push(window.setTimeout(applyRestore, 50));
            timeoutIds.push(
                window.setTimeout(() => {
                    applyRestore();
                    if (
                        this.pendingScrollRestoreCancel.get(scrollRoot) ===
                        cancel
                    )
                        this.pendingScrollRestoreCancel.delete(scrollRoot);
                }, 150)
            );
        };
    }
    private preserveFontInfoScrollPosition(render: () => void) {
        const restore = this.captureScrollPosition(
            this.getCurrentTabScrollRoot()
        );
        render();
        restore();
    }
    private forceRefreshVisibleAxesContent() {
        this.refreshVisibleTab('axes', { force: true });
    }
    private getRecordListStructureSignature<K extends 'id' | 'tag'>(
        records: ReadonlyArray<Partial<Record<K, string>>> | undefined,
        keyField: K
    ): string {
        return (records ?? [])
            .map((record, index) => record[keyField] ?? `index:${index}`)
            .join('|');
    }
    private getAxisListSummary(axisIndex: number): {
        primary: string;
        secondary: string;
    } {
        const axis = window.currentFontModel?.axes?.[axisIndex];
        return {
            primary: getLocalizedDictionarySummary(
                axis?.name,
                axis?.tag ?? `Axis ${axisIndex + 1}`
            ),
            secondary: axis?.tag ?? ''
        };
    }
    private getRecordListSummary(
        kind: 'station' | 'instance',
        index: number
    ): { primary: string; secondary: string[] } {
        const font = window.currentFontModel ?? undefined;
        const record =
            kind === 'station'
                ? font?.stations?.[index]
                : font?.instances?.[index];
        return {
            primary: getLocalizedDictionarySummary(
                record?.name,
                `${kind === 'station' ? 'Station' : 'Instance'} ${index + 1}`
            ),
            secondary: formatLocationSummary(
                font?.axes,
                record?.location as Record<string, number> | undefined
            )
        };
    }
    private getRecordListItems(
        container: HTMLElement | null | undefined
    ): HTMLElement[] {
        return Array.from(
            container?.querySelectorAll(
                '.fontinfo-records-list .fontinfo-record-item'
            ) ?? []
        ) as HTMLElement[];
    }
    private updateRecordListItemSummary(
        item: Element | undefined,
        summary: { primary: string; secondary: string | string[] }
    ) {
        const primary = item?.querySelector('.fontinfo-record-item-primary');
        const secondary = item?.querySelector(
            '.fontinfo-record-item-secondary'
        );
        if (primary) primary.textContent = summary.primary;
        if (secondary) {
            secondary.replaceChildren(
                ...asSummaryLines(summary.secondary).map((line) => {
                    const lineEl = document.createElement('div');
                    lineEl.className = 'fontinfo-record-item-secondary-line';
                    lineEl.textContent = line;
                    return lineEl;
                })
            );
        }
    }
    private refreshRecordSidebarItemSummary(
        tab: 'masters' | 'instances' | 'axes',
        index: number
    ) {
        if (this.currentTab !== tab) return;
        const container =
            tab === 'masters'
                ? this.stationsFieldsContainer
                : tab === 'instances'
                  ? this.instancesFieldsContainer
                  : this.axesFieldsContainer;
        const summary =
            tab === 'axes'
                ? this.getAxisListSummary(index)
                : this.getRecordListSummary(
                      tab === 'masters' ? 'station' : 'instance',
                      index
                  );
        this.updateRecordListItemSummary(
            this.getRecordListItems(container)[index],
            summary
        );
    }
    private refreshAxisSidebarItemSummary(axisIndex: number) {
        this.refreshRecordSidebarItemSummary('axes', axisIndex);
    }
    private createHelperText(text: string): HTMLElement {
        return createEl('div', 'localized-string-helper', text);
    }
    private createFieldShell(options: {
        label: string;
        dataField?: string;
    }): HTMLElement {
        const wrapper = createEl('div', 'localized-string-editor');
        if (options.dataField)
            wrapper.setAttribute('data-font-field', options.dataField);
        wrapper.appendChild(
            createEl('label', 'localized-string-label', options.label)
        );
        return wrapper;
    }
    private bindFieldCommitKeydown(
        input: HTMLInputElement | HTMLTextAreaElement,
        onCommit: () => void,
        onEscape: () => void
    ): void {
        input.addEventListener('blur', onCommit);
        input.addEventListener('keydown', (event) => {
            const keyboardEvent = event as KeyboardEvent;
            if (keyboardEvent.key === 'Escape') {
                keyboardEvent.preventDefault();
                onEscape();
                input.blur();
                return;
            }
            if (
                !(input instanceof HTMLInputElement) ||
                keyboardEvent.key !== 'Enter' ||
                keyboardEvent.isComposing
            )
                return;
            keyboardEvent.preventDefault();
            onCommit();
            input.blur();
        });
    }
    /**
     * Commit a field only when its text was edited: an untouched field can
     * show an older value than the one a collaborator set since. `onCommit`
     * returns the text to show, or null to refuse the edit.
     */
    private bindTrackedFieldCommit(
        input: HTMLInputElement | HTMLTextAreaElement,
        onCommit: (rawValue: string) => string | null
    ): void {
        const isFontOpen = trackOpenFont();
        let lastCommittedValue = input.value;
        this.bindFieldCommitKeydown(
            input,
            () => {
                if (input.value !== lastCommittedValue && isFontOpen()) {
                    input.value = onCommit(input.value) ?? lastCommittedValue;
                    lastCommittedValue = input.value;
                }
                this.refreshTabAfterEditing();
            },
            () => {
                input.value = lastCommittedValue;
            }
        );
    }
    private createSimpleFieldEditor(options: {
        label: string;
        value: string;
        multiline?: boolean;
        inputType?: 'text' | 'number' | 'datetime-local';
        placeholder?: string;
        helperText?: string;
        onCommit: (rawValue: string) => string | null;
        step?: string;
        min?: string;
        dataField?: string;
    }): HTMLElement {
        const wrapper = this.createFieldShell({
            label: options.label,
            dataField: options.dataField
        });
        const input = options.multiline
            ? document.createElement('textarea')
            : document.createElement('input');
        input.className = options.multiline
            ? 'localized-string-input localized-string-textarea'
            : 'localized-string-input';
        if (!options.multiline && input instanceof HTMLInputElement) {
            input.type = options.inputType ?? 'text';
            if (options.step) input.step = options.step;
            if (options.min) input.min = options.min;
        }
        if (options.placeholder) input.placeholder = options.placeholder;
        input.value = options.value;
        wrapper.appendChild(input);
        if (options.helperText)
            wrapper.appendChild(this.createHelperText(options.helperText));
        this.bindTrackedFieldCommit(input, options.onCommit);
        return wrapper;
    }
    private createCreatedFieldEditor(date?: Date | string): HTMLElement {
        const wrapper = this.createFieldShell({
            label: 'Created',
            dataField: 'date'
        });
        const input = createEl('input', 'localized-string-input');
        input.type = 'datetime-local';
        let lastCommittedValue = formatDateTimeLocal(date);
        input.value = lastCommittedValue;
        wrapper.appendChild(input);
        const actions = createEl('div', 'fontinfo-field-actions');
        actions.appendChild(
            createButton('localized-string-locales-button', 'Now', () => {
                const nextDate = new Date();
                const formattedValue = formatDateTimeLocal(nextDate);
                this.commitRootFontFieldValue('date', nextDate);
                lastCommittedValue = formattedValue;
                input.value = formattedValue;
            })
        );
        wrapper.appendChild(actions);
        wrapper.appendChild(
            this.createHelperText(
                'Written to head.created. Shown in your local time and stored as UTC. Now stamps the current date and time.'
            )
        );
        const isFontOpen = trackOpenFont();
        this.bindFieldCommitKeydown(
            input,
            () => {
                // The field shows minutes only, so writing back an untouched
                // date would drop its seconds.
                if (input.value === lastCommittedValue || !isFontOpen()) {
                    this.refreshTabAfterEditing();
                    return;
                }
                const nextValue = parseDateTimeLocalInput(input.value);
                if (!nextValue) {
                    input.value = lastCommittedValue;
                    return;
                }
                this.commitRootFontFieldValue('date', nextValue);
                lastCommittedValue = formatDateTimeLocal(nextValue);
                input.value = lastCommittedValue;
            },
            () => {
                input.value = lastCommittedValue;
            }
        );
        return wrapper;
    }
    private createVersionFieldEditor(version?: [number, number]): HTMLElement {
        const wrapper = this.createFieldShell({
            label: 'Version',
            dataField: 'version'
        });
        const fields = createEl('div', 'fontinfo-version-fields');
        const makePartInput = (placeholder: string) => {
            const input = createEl('input', 'localized-string-input');
            input.type = 'number';
            input.step = '1';
            input.min = '0';
            input.placeholder = placeholder;
            return input;
        };
        const majorInput = makePartInput('Major');
        const minorInput = makePartInput('Minor');
        const setInputsFromVersion = (
            nextVersion: [number, number] | undefined
        ): void => {
            majorInput.value = nextVersion ? String(nextVersion[0]) : '';
            minorInput.value = nextVersion ? String(nextVersion[1]) : '';
        };
        let lastCommittedVersion = cloneVersionValue(version);
        setInputsFromVersion(lastCommittedVersion);
        const isFontOpen = trackOpenFont();
        const commit = (): void => {
            const [lastMajor, lastMinor] = (lastCommittedVersion ?? []).map(
                String
            );
            const majorEdited = majorInput.value !== (lastMajor ?? '');
            const minorEdited = minorInput.value !== (lastMinor ?? '');
            if ((!majorEdited && !minorEdited) || !isFontOpen()) {
                this.refreshTabAfterEditing();
                return;
            }
            // A collaborator may have changed the other part meanwhile.
            const live = window.currentFontModel?.version;
            if (live && !majorEdited) majorInput.value = String(live[0]);
            if (live && !minorEdited) minorInput.value = String(live[1]);
            const nextMajor = parseIntegerInput(majorInput.value);
            const nextMinor = parseIntegerInput(minorInput.value);
            if (
                typeof nextMajor !== 'number' ||
                typeof nextMinor !== 'number'
            ) {
                setInputsFromVersion(lastCommittedVersion);
                return;
            }
            const nextVersion: [number, number] = [nextMajor, nextMinor];
            this.commitRootFontFieldValue('version', nextVersion);
            lastCommittedVersion = nextVersion;
            setInputsFromVersion(nextVersion);
        };
        for (const input of [majorInput, minorInput]) {
            this.bindFieldCommitKeydown(input, commit, () =>
                setInputsFromVersion(lastCommittedVersion)
            );
        }
        fields.append(majorInput, minorInput);
        wrapper.appendChild(fields);
        wrapper.appendChild(
            this.createHelperText(
                'Written to head.fontRevision, so 1 and 3 become 1.003. Name ID 5 defaults to “Version 1.003”; the compiler adds “;fontc” and its own version to it.'
            )
        );
        return wrapper;
    }
    private renderGeneralContent() {
        if (!this.generalFieldsContainer) return;
        const font = window.currentFontModel ?? undefined;
        if (!font) return;
        this.generalFieldsContainer.innerHTML = '';
        const { section, fields } = this.createFontInfoSection('Font');
        fields.appendChild(
            this.createSimpleFieldEditor({
                label: 'UPM',
                value: String(font.upm ?? ''),
                inputType: 'number',
                step: '1',
                min: '1',
                dataField: 'upm',
                helperText:
                    'Units per em, written to head.unitsPerEm. Most fonts use 1000.',
                onCommit: (rawValue) => {
                    const nextValue = parseIntegerInput(rawValue);
                    if (typeof nextValue !== 'number') return null;
                    this.commitRootFontFieldValue('upm', nextValue);
                    return String(nextValue);
                }
            })
        );
        fields.appendChild(this.createVersionFieldEditor(font.version));
        fields.appendChild(this.createCreatedFieldEditor(font.date));
        fields.appendChild(
            this.createSimpleFieldEditor({
                label: 'Note',
                value: font.note ?? '',
                multiline: true,
                dataField: 'note',
                helperText:
                    'Kept in the source file only, never written to the compiled font. Leave blank to remove the note.',
                onCommit: (rawValue) => {
                    const nextValue =
                        rawValue.trim().length > 0 ? rawValue : undefined;
                    this.commitRootFontFieldValue('note', nextValue);
                    return nextValue ?? '';
                }
            })
        );
        this.generalFieldsContainer.appendChild(section);
    }
    private renderNamesContent() {
        if (!this.namesFieldsContainer) return;
        const font = window.currentFontModel;
        const names = font?.names ?? {};
        this.namesFieldsContainer.innerHTML = '';
        this.namesFieldEditors.clear();
        const context = this.buildNameFallbackContext();
        const isFontOpen = trackOpenFont();
        FONT_NAME_GROUPS.forEach((group) => {
            const { section: groupEl, fields: fieldsEl } =
                this.createFontInfoSection(group.title, group.description);
            group.fields.forEach((field) => {
                const editor = createLocalizedStringEditor({
                    label: field.label,
                    labelDetail: `name ID ${field.nameId}`,
                    value: names[field.key],
                    multiline: field.multiline,
                    placeholder: field.placeholder?.(context),
                    note: field.note?.(context),
                    onCommit: (nextValue, previousValue) => {
                        if (!isFontOpen()) return;
                        this.commitNameFieldValue(
                            field.key,
                            applyLocalizedStringEdit(
                                window.currentFontModel?.names?.[field.key],
                                previousValue,
                                nextValue
                            )
                        );
                    }
                });
                editor.element.setAttribute('data-name-field', field.key);
                editor.element.addEventListener('focusout', () =>
                    this.refreshTabAfterEditing()
                );
                fieldsEl.appendChild(editor.element);
                this.namesFieldEditors.set(field.key, editor);
            });
            this.namesFieldsContainer?.appendChild(groupEl);
        });
    }
    /** The values fontc writes for empty name fields of the open font. */
    private buildNameFallbackContext(): NameFallbackContext {
        const font = window.currentFontModel ?? undefined;
        const names = (font?.names ?? {}) as Partial<
            Record<FontNameFieldKey, Babelfont.I18NDictionary>
        >;
        const read = (key: FontNameFieldKey): string => {
            const value = names[key];
            if (!value) return '';
            const values = Object.values(value);
            return value.dflt ?? (values.length === 1 ? values[0] : '') ?? '';
        };
        const axes = plainRecords<Babelfont.Axis>(font?.axes);
        const stations = plainRecords<Babelfont.Master>(font?.stations).map(
            (station) => ({
                name:
                    typeof station.name === 'string'
                        ? station.name
                        : (station.name?.dflt ?? ''),
                location: Object.fromEntries(
                    Object.entries(station.location ?? {}).map(
                        ([tag, value]) => [tag, Number(value)]
                    )
                )
            })
        );
        const defaultStyle =
            findDefaultStation(axes, stations)?.name || 'Regular';
        const family = read('family_name');
        const typographicFamily = read('typographic_family') || family;
        const typographicSubfamily =
            read('typographic_subfamily') || defaultStyle;
        const familyWords = [family, ...defaultStyle.split(/\s+/)];
        while (
            ['Regular', 'Bold', 'Italic'].includes(
                familyWords[familyWords.length - 1]
            )
        )
            familyWords.pop();
        const [major, minor] = (font?.version ?? [1, 0]) as [number, number];
        const vendor =
            String(
                (font?.custom_ot_values as Babelfont.CustomOTValues | undefined)
                    ?.os2_vendor_id ?? ''
            ) || 'NONE';
        const postscriptName =
            `${typographicFamily.replace(/\s/g, '')}-${typographicSubfamily}`
                .split('')
                .filter((character) => {
                    const code = character.charCodeAt(0);
                    return (
                        code >= 33 &&
                        code < 127 &&
                        !'[](){}<>/%'.includes(character)
                    );
                })
                .join('');
        return {
            typographicFamily,
            typographicSubfamily,
            computedFamilyName: familyWords.filter(Boolean).join(' '),
            version: `Version ${major}.${String(minor).padStart(3, '0')}`,
            vendor,
            postscriptName
        };
    }
    private createCheckboxFieldEditor(options: {
        label: string;
        checked: boolean;
        helperText?: string;
        dataField?: string;
        onCommit: (checked: boolean) => void;
    }): HTMLElement {
        const wrapper = this.createFieldShell({
            label: options.label,
            dataField: options.dataField
        });
        const checkboxLabel = document.createElement('label');
        checkboxLabel.className = 'feature-auto-checkbox';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = options.checked;
        input.addEventListener('change', () => options.onCommit(input.checked));
        const text = document.createElement('span');
        text.textContent = 'Enabled';
        checkboxLabel.append(input, text);
        wrapper.appendChild(checkboxLabel);
        if (options.helperText)
            wrapper.appendChild(this.createHelperText(options.helperText));
        return wrapper;
    }
    private createRecordListButton(options: {
        primary: string;
        secondary: string | string[];
        selected: boolean;
        onClick: (event: MouseEvent) => void;
        draggable?: boolean;
        onDragStart?: (event: DragEvent) => void;
        onDragOver?: (event: DragEvent) => void;
        onDrop?: (event: DragEvent) => void;
        onDragEnd?: () => void;
    }): HTMLButtonElement {
        const button = createEl(
            'button',
            `editor-drawing-item fontinfo-record-item${options.selected ? ' selected' : ''}`
        );
        button.type = 'button';
        button.addEventListener('click', options.onClick);
        if (options.draggable) {
            button.draggable = true;
            button.classList.add('draggable-feature');
            button.addEventListener('dragstart', (event) =>
                options.onDragStart?.(event)
            );
            button.addEventListener('dragover', (event) =>
                options.onDragOver?.(event)
            );
            button.addEventListener('drop', (event) => options.onDrop?.(event));
            button.addEventListener('dragend', () => options.onDragEnd?.());
        }
        const content = createEl(
            'div',
            'editor-drawing-item-content fontinfo-record-item-content'
        );
        const primary = createEl(
            'div',
            'fontinfo-record-item-primary station-item-name',
            options.primary
        );
        const secondary = createEl(
            'div',
            'fontinfo-record-item-secondary station-item-location'
        );
        secondary.replaceChildren(
            ...asSummaryLines(options.secondary).map((line) =>
                createEl(
                    'div',
                    'fontinfo-record-item-secondary-line station-item-location-line',
                    line
                )
            )
        );
        content.append(primary, secondary);
        button.appendChild(content);
        if (options.draggable) {
            button.appendChild(
                createEl(
                    'span',
                    'material-symbols-outlined feature-drag-handle',
                    'drag_indicator'
                )
            );
        }
        return button;
    }
    private createRecordsSidebarHeader(options: {
        title: string;
        canRemove: boolean;
        onAdd: () => void;
        onRemove: () => void;
        disabledReason?: string;
    }): HTMLElement {
        const header = createEl('div', 'editor-drawings-header');
        const title = createEl('div', 'editor-section-title');
        title.appendChild(
            createEl('span', 'editor-section-title-text', options.title)
        );
        const actions = createEl('div', 'editor-drawings-header-actions');
        const makeActionButton = (
            action: 'add' | 'remove',
            symbol: string,
            onClick: () => void,
            disabled: boolean
        ) => {
            const btn = createButton(
                'editor-drawing-add-button',
                symbol,
                onClick,
                `${action === 'add' ? 'Add' : 'Remove'} ${options.title.slice(0, -1).toLowerCase()}`
            );
            btn.setAttribute(
                'data-fontinfo-list-action',
                `${options.title.toLowerCase()}-${action}`
            );
            btn.disabled = disabled;
            if (options.disabledReason) btn.title = options.disabledReason;
            btn.addEventListener('mousedown', (event) =>
                event.preventDefault()
            );
            return btn;
        };
        actions.append(
            makeActionButton(
                'add',
                '+',
                options.onAdd,
                !!options.disabledReason
            ),
            makeActionButton(
                'remove',
                '−',
                options.onRemove,
                !options.canRemove || !!options.disabledReason
            )
        );
        header.append(title, actions);
        return header;
    }
    private appendCustomOTGroups(options: {
        container: HTMLElement;
        customOTValues: Partial<Babelfont.CustomOTValues>;
        dataFieldPrefix: string;
        sectionTitle?: string;
        sectionHelperText?: string;
        onCommit: (key: CustomOTFieldKey, nextValue: unknown) => void;
    }) {
        if (options.sectionTitle) {
            const introSection = document.createElement('section');
            introSection.className = 'fontinfo-name-group';
            const titleEl = document.createElement('h3');
            titleEl.className = 'sidebar-section-title';
            titleEl.textContent = options.sectionTitle;
            introSection.appendChild(titleEl);
            if (options.sectionHelperText) {
                introSection.appendChild(
                    this.createHelperText(options.sectionHelperText)
                );
            }
            options.container.appendChild(introSection);
        }
        CUSTOM_OT_GROUPS.forEach((group) => {
            const { section: groupEl, fields: fieldsEl } =
                this.createFontInfoSection(group.title, group.description);
            group.fields.forEach((field) => {
                const currentValue = options.customOTValues[field.key];
                const formattedValue =
                    field.kind === 'number-list'
                        ? formatNumberListValue(
                              currentValue as number[] | undefined
                          )
                        : currentValue === undefined || currentValue === null
                          ? ''
                          : String(currentValue);
                const editor = this.createSimpleFieldEditor({
                    label: field.label,
                    value: formattedValue,
                    inputType: field.kind === 'integer' ? 'number' : undefined,
                    step: field.kind === 'integer' ? '1' : undefined,
                    placeholder: field.placeholder,
                    dataField: `${options.dataFieldPrefix}.${field.key}`,
                    helperText: field.helperText,
                    onCommit: (rawValue) => {
                        let nextValue: unknown;
                        if (field.kind === 'integer') {
                            const parsedValue = parseIntegerInput(rawValue);
                            if (parsedValue === null) return null;
                            nextValue = parsedValue;
                        } else if (field.kind === 'number-list') {
                            const parsedValue = parseNumberListInput(
                                rawValue,
                                field.exactLength
                            );
                            if (parsedValue === null) return null;
                            nextValue = parsedValue;
                        } else {
                            nextValue =
                                rawValue.trim().length > 0
                                    ? rawValue
                                    : undefined;
                        }
                        options.onCommit(field.key, nextValue);
                        if (field.kind === 'number-list') {
                            return formatNumberListValue(
                                nextValue as number[] | undefined
                            );
                        }
                        return nextValue === undefined || nextValue === null
                            ? ''
                            : String(nextValue);
                    }
                });
                if (field.bits)
                    this.appendBitFieldOptions(editor, field.bits, field.key);
                fieldsEl.appendChild(editor);
            });
            options.container.appendChild(groupEl);
        });
    }
    /**
     * Checkboxes for the bits of an integer field. Ticking one writes the
     * new number into the field and commits it the same way as typing.
     */
    private appendBitFieldOptions(
        editor: HTMLElement,
        bits: Array<[number, string]>,
        key: CustomOTFieldKey
    ): void {
        const input = editor.querySelector('.localized-string-input');
        if (!(input instanceof HTMLInputElement)) return;
        const list = document.createElement('div');
        list.className = 'fontinfo-bit-list';
        const checkboxes: Array<[number, HTMLInputElement]> = [];
        const currentValue = (): number => {
            const parsed = parseIntegerInput(input.value);
            return typeof parsed === 'number' ? parsed : 0;
        };
        const sync = (): void => {
            const value = currentValue();
            for (const [bit, checkbox] of checkboxes)
                checkbox.checked = (value & (1 << bit)) !== 0;
        };
        for (const [bit, label] of bits) {
            const option = document.createElement('label');
            option.className = 'fontinfo-bit-option';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.addEventListener('change', () => {
                // Change this bit only: a collaborator may have set others.
                const value =
                    Number(window.currentFontModel?.custom_ot_values?.[key]) ||
                    0;
                input.value = String(
                    checkbox.checked ? value | (1 << bit) : value & ~(1 << bit)
                );
                input.dispatchEvent(new Event('blur'));
            });
            const text = document.createElement('span');
            text.textContent = label;
            const number = document.createElement('span');
            number.className = 'fontinfo-bit-number';
            number.textContent = `bit ${bit}`;
            option.append(checkbox, text, number);
            list.appendChild(option);
            checkboxes.push([bit, checkbox]);
        }
        input.addEventListener('input', sync);
        input.addEventListener('blur', sync);
        sync();
        const helper = editor.querySelector('.localized-string-helper');
        editor.insertBefore(list, helper);
    }
    private appendLocationSection(options: {
        container: HTMLElement;
        title: string;
        dataFieldPrefix: string;
        location?: Record<string, number>;
        onCommit: (axisTag: string, nextValue: number | undefined) => void;
    }) {
        const font = window.currentFontModel ?? undefined;
        const { section, fields: fieldsEl } = this.createFontInfoSection(
            options.title
        );
        const locationKeys = getLocationKeys(font?.axes, options.location);
        const axes = (font?.axes ?? []) as Babelfont.Axis[];
        locationKeys.forEach((axisTag) => {
            const axis = axes.find((item) => item.tag === axisTag);
            const currentValue = options.location?.[axisTag];
            const axisName = axis
                ? getLocalizedDictionarySummary(axis.name, axis.tag)
                : axisTag;
            const label = axis ? `${axisName} (${axis.tag})` : axisTag;
            const defaultDesignValue =
                axis?.default !== undefined
                    ? (
                          userspaceToDesignspace(
                              { [axisTag]: axis.default } as UserspaceLocation,
                              axes
                          ) as Record<string, number>
                      )[axisTag]
                    : undefined;
            const describe = (designValue: number | undefined): string => {
                if (!axis)
                    return 'Location on an axis the font no longer lists.';
                const value = designValue ?? defaultDesignValue;
                if (value === undefined)
                    return 'Design value: the coordinate you draw at.';
                const userValue = (
                    designspaceToUserspace(
                        { [axisTag]: value } as DesignspaceLocation,
                        axes
                    ) as Record<string, number>
                )[axisTag];
                return `Design value. People see it as ${formatAxisValue(Number(userValue))} on the ${axisName} axis.`;
            };
            const editor = this.createSimpleFieldEditor({
                label,
                value: currentValue === undefined ? '' : String(currentValue),
                inputType: 'number',
                placeholder:
                    defaultDesignValue !== undefined
                        ? `Default ${formatAxisValue(Number(defaultDesignValue))}`
                        : 'Leave blank for default',
                dataField: `${options.dataFieldPrefix}.${axisTag}`,
                helperText: describe(currentValue),
                onCommit: (rawValue) => {
                    const parsedValue = parseNumericInput(rawValue);
                    if (parsedValue === null) return null;
                    // The axis was removed or renamed while the field had focus.
                    if (
                        axis &&
                        !this.getRecords('axis').some(
                            (item) => item.tag === axisTag
                        )
                    )
                        return null;
                    options.onCommit(axisTag, parsedValue);
                    const helper = editor.querySelector(
                        '.localized-string-helper'
                    );
                    if (helper) helper.textContent = describe(parsedValue);
                    return parsedValue === undefined ? '' : String(parsedValue);
                }
            });
            fieldsEl.appendChild(editor);
        });
        if (locationKeys.length === 0) {
            fieldsEl.remove();
            section.appendChild(
                this.createHelperText(
                    'No axes defined, so there are no location coordinates to edit.'
                )
            );
        }
        options.container.appendChild(section);
    }
    /** A Font info section: title, optional description, and a fields list. */
    private createFontInfoSection(
        title: string,
        description?: string
    ): { section: HTMLElement; fields: HTMLElement } {
        const section = document.createElement('section');
        section.className = 'fontinfo-name-group';
        const titleEl = document.createElement('h3');
        titleEl.className = 'sidebar-section-title';
        titleEl.textContent = title;
        section.appendChild(titleEl);
        if (description) {
            const descriptionEl = document.createElement('p');
            descriptionEl.className = 'fontinfo-section-description';
            descriptionEl.textContent = description;
            section.appendChild(descriptionEl);
        }
        const fields = document.createElement('div');
        fields.className = 'fontinfo-name-group-fields';
        section.appendChild(fields);
        return { section, fields };
    }
    /** A labelled number input that commits on blur or Enter. */
    private createMetricNumberInput(options: {
        value: number | undefined;
        caption?: string;
        placeholder?: string;
        ariaLabel: string;
        dataField: string;
        disabled?: boolean;
        onCommit: (nextValue: number | undefined) => void;
    }): HTMLElement {
        const wrapper = document.createElement('label');
        wrapper.className = 'fontinfo-metric-input';
        wrapper.setAttribute('data-font-field', options.dataField);
        if (options.caption) {
            const caption = document.createElement('span');
            caption.className = 'fontinfo-metric-caption';
            caption.textContent = options.caption;
            wrapper.appendChild(caption);
        }
        const input = document.createElement('input');
        input.type = 'number';
        input.className = 'localized-string-input';
        input.setAttribute('aria-label', options.ariaLabel);
        input.value = options.value === undefined ? '' : String(options.value);
        if (options.placeholder) input.placeholder = options.placeholder;
        input.disabled = Boolean(options.disabled);
        this.bindTrackedFieldCommit(input, (raw) => {
            const parsedValue = parseNumericInput(raw);
            if (parsedValue === null) return null;
            options.onCommit(parsedValue);
            return parsedValue === undefined ? '' : String(parsedValue);
        });
        wrapper.appendChild(input);
        return wrapper;
    }
    /** One row: label (with an optional technical key) and its inputs. */
    private createMetricRow(options: {
        label: string;
        detail?: string;
        helper?: string;
        inputs: HTMLElement[];
    }): HTMLElement {
        const row = document.createElement('div');
        row.className = 'localized-string-editor fontinfo-metric-row';
        const label = document.createElement('div');
        label.className = 'localized-string-label';
        label.textContent = options.label;
        if (options.detail) {
            const detail = document.createElement('small');
            detail.className = 'fontinfo-field-key';
            detail.textContent = options.detail;
            label.appendChild(detail);
        }
        row.appendChild(label);
        const inputs = document.createElement('div');
        inputs.className = 'fontinfo-metric-inputs';
        options.inputs.forEach((input) => inputs.appendChild(input));
        row.appendChild(inputs);
        if (options.helper)
            row.appendChild(this.createHelperText(options.helper));
        return row;
    }
    /**
     * Set or remove (`value: undefined`) station metrics as one undo step.
     * A single edit of an existing value keeps the plain station-metric path.
     */
    private commitStationMetricChanges(
        stationIndex: number,
        label: string,
        changes: Array<{ key: string; value: number | undefined }>
    ): void {
        const station = window.currentFontModel?.stations?.[stationIndex];
        if (!station) return;
        const currentMetrics = (station.metrics ?? {}) as Record<
            string,
            number
        >;
        const effective = changes.filter(
            (change) => currentMetrics[change.key] !== change.value
        );
        if (effective.length === 0) return;
        if (effective.length === 1 && effective[0].value !== undefined) {
            this.commitStationMetricValue(
                stationIndex,
                effective[0].key,
                effective[0].value
            );
            return;
        }
        this.commitMultipleFontPathChanges({
            label,
            changes: effective.map((change) => ({
                op: change.value === undefined ? 'remove' : 'set',
                path: ['masters', stationIndex, 'metrics', change.key],
                oldValue: currentMetrics[change.key],
                newValue: change.value
            })),
            applyLocal: () => {
                const metrics = {
                    ...((station.metrics ?? {}) as Record<string, number>)
                };
                for (const change of effective) {
                    if (change.value === undefined) delete metrics[change.key];
                    else metrics[change.key] = change.value;
                }
                station.metrics = metrics;
            },
            markDirtyKey: 'font-info-station-metric'
        });
    }
    private appendStationMetricsSections(
        detail: HTMLElement,
        stationIndex: number,
        initialMetrics: Record<string, number>
    ): void {
        const font = window.currentFontModel ?? undefined;
        const upm = Number(font?.upm) || 1000;
        const metrics: Record<string, number> = { ...initialMetrics };
        const prefix = `masters.${stationIndex}.metrics`;
        const tracked = this.trackRecord('station', stationIndex);
        const afterCommitHooks: Array<() => void> = [];
        const setMetrics = (
            label: string,
            changes: Array<{ key: string; value: number | undefined }>
        ): void => {
            tracked.withIndex((index) =>
                this.commitStationMetricChanges(index, label, changes)
            );
            for (const change of changes) {
                if (change.value === undefined) delete metrics[change.key];
                else metrics[change.key] = change.value;
            }
            afterCommitHooks.forEach((hook) => hook());
        };
        const setMetric = (key: string, value: number | undefined): void =>
            setMetrics('Edit metric', [{ key, value }]);
        const numberOrUndefined = (key: string): number | undefined =>
            Number.isFinite(metrics[key]) ? metrics[key] : undefined;
        const createMetricPairRow = (options: {
            label: string;
            helper?: string;
            valueKey: string;
            zoneKey: string;
            value: number | undefined;
            positionPlaceholder?: string;
            disabled?: boolean;
            ariaPrefix: string;
        }) =>
            this.createMetricRow({
                label: options.label,
                helper: options.helper,
                inputs: [
                    this.createMetricNumberInput({
                        value: options.value,
                        caption: 'Position',
                        placeholder: options.positionPlaceholder,
                        ariaLabel: `${options.ariaPrefix} position`,
                        dataField: `${prefix}.${options.valueKey}`,
                        disabled: options.disabled,
                        onCommit: (nextValue) =>
                            setMetric(options.valueKey, nextValue)
                    }),
                    this.createMetricNumberInput({
                        value: numberOrUndefined(options.zoneKey),
                        caption: 'Zone',
                        placeholder: '0',
                        ariaLabel: `${options.ariaPrefix} zone`,
                        dataField: `${prefix}.${options.zoneKey}`,
                        onCommit: (nextValue) =>
                            setMetric(options.zoneKey, nextValue)
                    })
                ]
            });
        // Vertical metrics with zones and a preview.
        const vertical = this.createFontInfoSection(
            'Vertical metrics',
            'Guides in the glyph editor. A zone is the overshoot area beside its line: the editor draws it and Glyphs files keep it, but the compiler does not use zones.'
        );
        for (const spec of CORE_STATION_METRICS) {
            const valueKey = coreMetricKey(metrics, spec);
            const zoneKey = coreZoneKey(metrics, spec);
            const isBaseline = spec.type === 'baseline';
            vertical.fields.appendChild(
                createMetricPairRow({
                    label: spec.label,
                    helper: spec.helper,
                    valueKey,
                    zoneKey,
                    value: isBaseline ? 0 : numberOrUndefined(valueKey),
                    disabled: isBaseline,
                    ariaPrefix: spec.label
                })
            );
        }
        const angleKey = italicAngleKey(metrics);
        vertical.fields.appendChild(
            this.createMetricRow({
                label: 'Italic angle',
                helper: 'Degrees, positive leans right. Written to post.italicAngle and the hhea caret slope. A non-zero angle also marks the font as italic, unless Custom OT Values sets the style flags.',
                inputs: [
                    this.createMetricNumberInput({
                        value: numberOrUndefined(angleKey),
                        caption: 'Degrees',
                        placeholder: '0',
                        ariaLabel: 'Italic angle in degrees',
                        dataField: `${prefix}.${angleKey}`,
                        onCommit: (nextValue) => setMetric(angleKey, nextValue)
                    })
                ]
            })
        );
        const body = createEl('div', 'fontinfo-metrics-body');
        vertical.section.replaceChild(body, vertical.fields);
        const previewHolder = createEl(
            'div',
            'fontinfo-metrics-preview-holder'
        );
        body.append(vertical.fields, previewHolder);
        const renderPreview = (): void => {
            previewHolder.replaceChildren(
                createMetricsPreview({
                    lines: CORE_STATION_METRICS.flatMap((spec) => {
                        const y =
                            spec.type === 'baseline'
                                ? 0
                                : numberOrUndefined(
                                      coreMetricKey(metrics, spec)
                                  );
                        if (y === undefined) return [];
                        return [
                            {
                                label: spec.label,
                                y,
                                zone:
                                    numberOrUndefined(
                                        coreZoneKey(metrics, spec)
                                    ) ?? 0
                            }
                        ];
                    }),
                    italicAngle: numberOrUndefined(italicAngleKey(metrics)) ?? 0
                })
            );
        };
        renderPreview();
        afterCommitHooks.push(renderPreview);
        detail.appendChild(vertical.section);
        // Metrics for one writing script, as Glyphs metric filters.
        const scriptSection = this.createFontInfoSection(
            'Writing-script metrics',
            'Metrics for the glyphs of one writing script, like metrics with a script filter in Glyphs. The editor shows them for glyphs of that script, from the glyph’s own script or from Glyph Data. Glyphs files keep them; the compiler does not use them.'
        );
        const scripts = scriptsWithMetrics(metrics);
        for (const script of scripts) {
            const scriptLabel = glyphsScriptLabel(script);
            const header = createEl('div', 'fontinfo-script-metrics-header');
            header.append(
                createEl('span', 'fontinfo-script-metrics-name', scriptLabel),
                createButton(
                    'localized-string-locales-button',
                    'Remove',
                    () => {
                        setMetrics(
                            'Remove writing-script metrics',
                            Object.keys(metrics)
                                .filter(
                                    (key) =>
                                        parseScopedMetricKey(key)?.script ===
                                        script
                                )
                                .map((key) => ({ key, value: undefined }))
                        );
                        this.renderStationsContent();
                    },
                    `Remove ${scriptLabel} metrics`
                )
            );
            scriptSection.fields.appendChild(header);
            for (const spec of SCRIPT_METRIC_TYPES) {
                const valueKey = scriptMetricKey(spec.type, script);
                const zoneKey = scriptMetricKey(spec.type, script, true);
                const fallback = numberOrUndefined(
                    coreMetricKey(metrics, spec)
                );
                scriptSection.fields.appendChild(
                    createMetricPairRow({
                        label: spec.label,
                        valueKey,
                        zoneKey,
                        value: numberOrUndefined(valueKey),
                        positionPlaceholder:
                            fallback === undefined ? '' : String(fallback),
                        ariaPrefix: `${scriptLabel} ${spec.label}`
                    })
                );
            }
        }
        if (scripts.length === 0) {
            scriptSection.fields.appendChild(
                createEl(
                    'div',
                    'localized-string-helper',
                    'No writing script has its own metrics.'
                )
            );
        }
        const addSelect = createEl(
            'select',
            'localized-string-input fontinfo-script-add'
        );
        addSelect.setAttribute(
            'aria-label',
            'Add metrics for a writing script'
        );
        addSelect.append(
            new Option('Add a writing script…', ''),
            ...GLYPHS_METRIC_SCRIPTS.filter(
                ([script]) => !scripts.includes(script)
            ).map(([script, label]) => new Option(label, script))
        );
        addSelect.addEventListener('change', () => {
            const script = addSelect.value;
            if (!script) return;
            const xHeightSpec = SCRIPT_METRIC_TYPES.find(
                (spec) => spec.type === 'xHeight'
            );
            const startValue = xHeightSpec
                ? numberOrUndefined(coreMetricKey(metrics, xHeightSpec))
                : undefined;
            setMetrics('Add writing-script metrics', [
                {
                    key: scriptMetricKey('xHeight', script),
                    value: startValue ?? 0
                },
                {
                    key: scriptMetricKey('xHeight', script, true),
                    value: 0
                }
            ]);
            this.renderStationsContent();
        });
        scriptSection.section.appendChild(addSelect);
        detail.appendChild(scriptSection.section);
        // Line spacing, with the values fontc derives for empty fields.
        const spacing = this.createFontInfoSection(
            'Line spacing',
            'How far apart lines of text sit. Written to the OS/2 and hhea tables. Empty fields show the value the compiler writes in their place.'
        );
        const { table, tbody } = createLabeledTable('fontinfo-line-spacing', [
            '',
            'Typo',
            'hhea',
            'Win'
        ]);
        const spacingInputs: Array<{
            key: keyof ReturnType<typeof lineSpacingDefaults>;
            input: HTMLInputElement | null;
        }> = [];
        const spacingRows: Array<
            [string, Array<keyof ReturnType<typeof lineSpacingDefaults> | null>]
        > = [
            ['Ascender', ['TypoAscender', 'HheaAscender', 'WinAscent']],
            ['Descender', ['TypoDescender', 'HheaDescender', 'WinDescent']],
            ['Line gap', ['TypoLineGap', 'HheaLineGap', null]]
        ];
        const defaults = lineSpacingDefaults(metrics, upm);
        for (const [rowLabel, keys] of spacingRows) {
            const row = document.createElement('tr');
            const header = createEl('th', undefined, rowLabel);
            header.scope = 'row';
            row.appendChild(header);
            for (const key of keys) {
                const cell = document.createElement('td');
                if (key === null) {
                    cell.className = 'fontinfo-line-spacing-empty';
                    cell.textContent = 'n/a';
                } else {
                    const existingKey = findMetricKey(metrics, [key]) ?? key;
                    const field = this.createMetricNumberInput({
                        value: numberOrUndefined(existingKey),
                        placeholder: String(defaults[key]),
                        ariaLabel: `${key} line spacing value`,
                        dataField: `${prefix}.${existingKey}`,
                        onCommit: (nextValue) =>
                            setMetric(existingKey, nextValue)
                    });
                    spacingInputs.push({
                        key,
                        input: field.querySelector('input')
                    });
                    cell.appendChild(field);
                }
                row.appendChild(cell);
            }
            tbody.appendChild(row);
        }
        spacing.fields.append(
            table,
            createEl(
                'div',
                'localized-string-helper',
                'Typo: OS/2 sTypo values, used when “Use typo metrics” (fsSelection bit 7) is set in Custom OT Values. hhea: used by macOS and iOS. Win: OS/2 usWin values; Windows clips glyphs outside them. Win descent is a positive number.'
            )
        );
        afterCommitHooks.push(() => {
            const nextDefaults = lineSpacingDefaults(metrics, upm);
            for (const { key, input } of spacingInputs) {
                if (input) input.placeholder = String(nextDefaults[key]);
            }
        });
        detail.appendChild(spacing.section);
        // Any other station values, such as Glyphs metrics without a type.
        const otherKeys = Object.keys(metrics)
            .filter(
                (key) =>
                    !isStructuredStationMetricKey(key) &&
                    !isHiddenStationMetricsPanelKey(key)
            )
            .sort((left, right) => left.localeCompare(right));
        if (otherKeys.length > 0) {
            const other = this.createFontInfoSection(
                'Other metrics',
                'More values from the source file. Known OpenType values such as underline, strikeout and subscript positions reach the compiled font; other names stay in the source only.'
            );
            for (const key of otherKeys) {
                other.fields.appendChild(
                    this.createMetricRow({
                        label: key,
                        inputs: [
                            this.createMetricNumberInput({
                                value: numberOrUndefined(key),
                                ariaLabel: key,
                                dataField: `${prefix}.${key}`,
                                onCommit: (nextValue) =>
                                    setMetric(key, nextValue)
                            })
                        ]
                    })
                );
            }
            detail.appendChild(other.section);
        }
    }
    private createIdentityNameSection(options: {
        description?: string;
        value: Babelfont.I18NDictionary | undefined;
        dataField: string;
        onCommit: LocalizedStringEditorOptions['onCommit'];
    }): { section: HTMLElement; fields: HTMLElement } {
        const identity = this.createFontInfoSection(
            'Identity',
            options.description
        );
        const nameEditor = createLocalizedStringEditor({
            label: 'Name',
            value: options.value,
            onCommit: options.onCommit
        });
        nameEditor.element.setAttribute('data-font-field', options.dataField);
        nameEditor.element.addEventListener('focusout', () =>
            this.refreshTabAfterEditing()
        );
        identity.fields.appendChild(nameEditor.element);
        return identity;
    }
    private ensureFeaturesEditorInitialized() {
        if (!this.featuresEditorInitialized) {
            this.initializeFeaturesEditor();
            this.featuresEditorInitialized = true;
        }
    }
    private appendRecordIdentityAndLocationSections(
        detail: HTMLElement,
        kind: 'station' | 'instance',
        selectedIndex: number,
        record: {
            name?: Babelfont.I18NDictionary;
            location?: Record<string, number>;
        },
        identityDescription?: string
    ) {
        const fieldPrefix = kind === 'station' ? 'masters' : 'instances';
        const tracked = this.trackRecord(kind, selectedIndex);
        const identity = this.createIdentityNameSection({
            description: identityDescription,
            value: record.name,
            dataField: `${fieldPrefix}.${selectedIndex}.name`,
            onCommit: (nextValue, previousValue) =>
                tracked.withIndex((index) =>
                    this.commitRecordNameFieldValue(
                        kind,
                        index,
                        applyLocalizedStringEdit(
                            this.getRecord(kind, index).name,
                            previousValue,
                            nextValue
                        )
                    )
                )
        });
        detail.appendChild(identity.section);
        this.appendLocationSection({
            container: detail,
            title: 'Location',
            dataFieldPrefix: `${fieldPrefix}.${selectedIndex}.location`,
            location: cloneNumericRecord(record.location),
            onCommit: (axisTag, nextValue) =>
                tracked.withIndex((index) =>
                    this.commitRecordLocationValue(
                        kind,
                        index,
                        axisTag,
                        nextValue
                    )
                )
        });
    }
    private renderRecordsTab<T>(options: {
        container: HTMLElement | null;
        title: string;
        emptyMessage: string;
        records: readonly T[];
        getSelectedIndex: () => number;
        setSelectedIndex: (index: number) => void;
        getSelectedIndices: () => Set<number>;
        setSelectedIndices: (indices: Set<number>) => void;
        getSummary: (index: number) => {
            primary: string;
            secondary: string | string[];
        };
        dragController: RecordListDragController;
        onAdd: () => void;
        onRemove: () => void;
        onRerender: () => void;
        disabledReason?: string;
        beforeList?: (sidebar: HTMLElement) => void;
        decorateButton?: (
            btn: HTMLButtonElement,
            record: T,
            index: number
        ) => void;
        renderDetail: (
            detail: HTMLDivElement,
            selected: T,
            selectedIndex: number
        ) => void;
    }): void {
        if (!options.container) return;
        options.dragController.cancelDrag();
        options.container.innerHTML = '';
        const { records } = options;
        let selectedIndex = options.getSelectedIndex();
        let selectedIndices = options.getSelectedIndices();
        if (records.length === 0) {
            selectedIndex = 0;
            selectedIndices = new Set();
        } else {
            selectedIndex = Math.min(selectedIndex, records.length - 1);
            const clamped = new Set(
                [...selectedIndices].filter((i) => i < records.length)
            );
            selectedIndices =
                clamped.size > 0 ? clamped : new Set([selectedIndex]);
        }
        options.setSelectedIndex(selectedIndex);
        options.setSelectedIndices(selectedIndices);
        const layout = createEl('div', 'fontinfo-records-layout');
        const sidebar = createEl(
            'aside',
            'view-sidebar view-sidebar-left fontinfo-records-sidebar'
        );
        sidebar.appendChild(
            this.createRecordsSidebarHeader({
                title: options.title,
                canRemove: records.length > 0 && selectedIndices.size > 0,
                onAdd: options.onAdd,
                onRemove: options.onRemove,
                disabledReason: options.disabledReason
            })
        );
        options.beforeList?.(sidebar);
        const list = createEl(
            'div',
            'sidebar-list editor-drawings-list fontinfo-records-list'
        );
        records.forEach((record, index) => {
            const summary = options.getSummary(index);
            const btn = this.createRecordListButton({
                primary: summary.primary,
                secondary: summary.secondary,
                selected: selectedIndices.has(index),
                draggable: records.length > 1,
                onClick: (event: MouseEvent) => {
                    const currentIndices = options.getSelectedIndices();
                    const currentPrimary = options.getSelectedIndex();
                    if (event.ctrlKey || event.metaKey) {
                        if (currentIndices.has(index)) {
                            if (currentIndices.size > 1) {
                                options.setSelectedIndices(
                                    new Set(
                                        [...currentIndices].filter(
                                            (i) => i !== index
                                        )
                                    )
                                );
                            }
                        } else {
                            options.setSelectedIndices(
                                new Set([...currentIndices, index])
                            );
                            options.setSelectedIndex(index);
                        }
                    } else if (event.shiftKey) {
                        const lo = Math.min(currentPrimary, index);
                        const hi = Math.max(currentPrimary, index);
                        const newSet = new Set(currentIndices);
                        for (let i = lo; i <= hi; i++) newSet.add(i);
                        options.setSelectedIndices(newSet);
                        options.setSelectedIndex(index);
                    } else {
                        options.setSelectedIndices(new Set([index]));
                        options.setSelectedIndex(index);
                    }
                    options.onRerender();
                },
                onDragStart: (event) =>
                    options.dragController.onDragStart(event, index),
                onDragOver: (event) =>
                    options.dragController.onDragOver(event, index),
                onDrop: (event) => options.dragController.onDrop(event, index),
                onDragEnd: () => options.dragController.onDragEnd()
            });
            options.decorateButton?.(btn, record, index);
            list.appendChild(btn);
        });
        sidebar.appendChild(list);
        const detail = createEl('div', 'fontinfo-records-detail');
        const selected = records[selectedIndex];
        if (!selected)
            detail.appendChild(this.createHelperText(options.emptyMessage));
        else options.renderDetail(detail, selected, selectedIndex);
        layout.append(sidebar, detail);
        options.container.appendChild(layout);
    }
    private renderStationsContent() {
        if (!this.stationsFieldsContainer) return;
        const font = window.currentFontModel ?? undefined;
        const stations = plainRecords<Babelfont.Master>(font?.stations);
        this.renderedStationListSignature =
            this.getRecordListStructureSignature(stations, 'id');
        const topologyGate = this.getStationTopologyGate();
        this.renderedStationTopologyGateSignature =
            this.stationTopologyGateSignature(topologyGate);
        const topologyBlockedReason = topologyGate.allowed
            ? undefined
            : topologyGate.reason || 'Stations cannot be changed right now.';
        this.renderRecordsTab({
            ...this.recordSelectionAccessors('station'),
            container: this.stationsFieldsContainer,
            title: 'Stations',
            emptyMessage: 'No stations defined.',
            records: stations,
            getSummary: (index) => this.getRecordListSummary('station', index),
            dragController: this.stationDragController,
            onAdd: () => this.addStationRecord(),
            onRemove: () => this.removeSelectedStationRecord(),
            onRerender: () => this.renderStationsContent(),
            disabledReason: topologyBlockedReason,
            beforeList: (sidebar) => {
                if (topologyBlockedReason) {
                    sidebar.appendChild(
                        this.createStationTopologyBlockedNotice(
                            topologyBlockedReason,
                            topologyGate.canReopenWithAllGlyphs === true
                        )
                    );
                }
            },
            decorateButton: (btn, station) => {
                const stationId = (station as any).id as string | undefined;
                if (!stationId) return;
                const reinterpolateDisabled = topologyBlockedReason
                    ? ' disabled plugin-menu-item-disabled" aria-disabled="true'
                    : '';
                const menuHtml = `<div class="plugin-menu" tabindex="0" role="menu">
                    <div class="plugin-menu-item${reinterpolateDisabled}" data-action="reinterpolate" role="menuitem">
                        <span class="material-symbols-outlined">refresh</span>
                        <span>Reinterpolate all drawings</span>
                    </div>
                </div>`;
                attachCursorContextMenu(btn, {
                    backdropClass: 'fontinfo-station-context-menu-backdrop',
                    buildHtml: () => menuHtml,
                    onMenuShown: (menu) => {
                        if (topologyBlockedReason) {
                            menu.querySelectorAll('.plugin-menu-item').forEach(
                                (item) => {
                                    (item as HTMLElement).title =
                                        topologyBlockedReason;
                                }
                            );
                        }
                    },
                    onAction: (action) => {
                        if (action === 'reinterpolate') {
                            beginLoadingCursor();
                            this.reinterpolateDrawingsForStation(stationId)
                                .catch((err) => {
                                    // The station’s drawings are as they were.
                                    reportRefusedEdit(err);
                                })
                                .finally(() => {
                                    endLoadingCursor();
                                });
                        }
                    }
                });
            },
            renderDetail: (detail, selectedStation, selectedIndex) => {
                this.appendRecordIdentityAndLocationSections(
                    detail,
                    'station',
                    selectedIndex,
                    selectedStation as {
                        name?: Babelfont.I18NDictionary;
                        location?: Record<string, number>;
                    }
                );
                this.appendStationMetricsSections(
                    detail,
                    selectedIndex,
                    cloneNumericRecord(
                        selectedStation.metrics as
                            Record<string, number> | undefined
                    ) ?? {}
                );
            }
        });
    }
    private recordSelectionAccessors(kind: 'station' | 'instance' | 'axis') {
        const indexKey =
            kind === 'station'
                ? 'selectedStationIndex'
                : kind === 'instance'
                  ? 'selectedInstanceIndex'
                  : 'selectedAxisIndex';
        const indicesKey =
            kind === 'station'
                ? 'selectedStationIndices'
                : kind === 'instance'
                  ? 'selectedInstanceIndices'
                  : 'selectedAxisIndices';
        return {
            getSelectedIndex: () => this[indexKey],
            setSelectedIndex: (i: number) => {
                this[indexKey] = i;
            },
            getSelectedIndices: () => this[indicesKey],
            setSelectedIndices: (s: Set<number>) => {
                this[indicesKey] = s;
            }
        };
    }
    private renderInstancesContent() {
        if (!this.instancesFieldsContainer) return;
        const font = window.currentFontModel ?? undefined;
        const instances = font?.instances ?? [];
        this.renderedInstanceListSignature =
            this.getRecordListStructureSignature(instances, 'id');
        this.renderRecordsTab({
            ...this.recordSelectionAccessors('instance'),
            container: this.instancesFieldsContainer,
            title: 'Instances',
            emptyMessage: 'No instances defined.',
            records: instances,
            getSummary: (index) => this.getRecordListSummary('instance', index),
            dragController: this.instanceDragController,
            onAdd: () => this.addInstanceRecord(),
            onRemove: () => this.removeSelectedInstanceRecord(),
            onRerender: () => this.renderInstancesContent(),
            renderDetail: (detail, selectedInstance, selectedIndex) => {
                this.appendRecordIdentityAndLocationSections(
                    detail,
                    'instance',
                    selectedIndex,
                    selectedInstance as {
                        name?: Babelfont.I18NDictionary;
                        location?: Record<string, number>;
                    },
                    'The variable font lists each instance as a named instance under this name, in one language.'
                );
                const tracked = this.trackRecord('instance', selectedIndex);
                const linking = this.createFontInfoSection(
                    'Style linking',
                    'Kept in the source and in Glyphs files. The compiler does not use it: compiled names and style flags come from the default station.'
                );
                linking.fields.appendChild(
                    this.createSimpleFieldEditor({
                        label: 'Linked style',
                        value: selectedInstance.linked_style ?? '',
                        dataField: `instances.${selectedIndex}.linked_style`,
                        helperText:
                            'The instance this one is the bold or italic of, such as Regular.',
                        onCommit: (rawValue) => {
                            const nextValue =
                                rawValue.trim().length > 0
                                    ? rawValue.trim()
                                    : undefined;
                            tracked.withIndex((index) =>
                                this.commitInstanceFieldValue(
                                    index,
                                    'linked_style',
                                    nextValue
                                )
                            );
                            return nextValue ?? '';
                        }
                    })
                );
                detail.appendChild(linking.section);
            }
        });
    }
    private renderAxesContent() {
        if (!this.axesFieldsContainer) return;
        const font = window.currentFontModel ?? undefined;
        const axes = font?.axes ?? [];
        this.renderedAxisListSignature = this.getRecordListStructureSignature(
            axes,
            'tag'
        );
        this.renderRecordsTab({
            ...this.recordSelectionAccessors('axis'),
            container: this.axesFieldsContainer,
            title: 'Axes',
            emptyMessage: 'No axes defined.',
            records: axes,
            getSummary: (index) => this.getAxisListSummary(index),
            dragController: this.axisDragController,
            onAdd: () => this.addAxisRecord(),
            onRemove: () => this.removeSelectedAxisRecord(),
            onRerender: () => this.renderAxesContent(),
            renderDetail: (detail, selectedAxis, axisIndex) => {
                const tracked = this.trackRecord('axis', axisIndex);
                const identity = this.createIdentityNameSection({
                    value: selectedAxis.name,
                    dataField: `axes.${axisIndex}.name`,
                    onCommit: (nextValue, previousValue) =>
                        tracked.withIndex((index) =>
                            this.commitAxisNameFieldValue(
                                index,
                                applyLocalizedStringEdit(
                                    this.getRecord('axis', index).name,
                                    previousValue,
                                    nextValue
                                )
                            )
                        )
                });
                identity.fields.appendChild(
                    this.createSimpleFieldEditor({
                        label: 'Tag',
                        value: selectedAxis.tag ?? '',
                        dataField: `axes.${axisIndex}.tag`,
                        helperText:
                            'Four-character OpenType axis tag, e.g. wght.',
                        onCommit: (rawValue) => {
                            const trimmed = rawValue.trim().slice(0, 4);
                            tracked.withIndex(async (index) => {
                                await this.commitAxisTagFieldValue(
                                    index,
                                    trimmed
                                );
                                if (
                                    this.getRecord('axis', index)?.tag ===
                                    trimmed
                                )
                                    tracked.key = trimmed;
                            });
                            return trimmed;
                        }
                    })
                );
                detail.appendChild(identity.section);
                // Range: user values (fvar) and the design values they map to.
                const range = this.createFontInfoSection(
                    'Range',
                    'User values are what people pick in apps, such as 400 for Regular; they go into the fvar table. Design values are the coordinates your stations and instances sit at. Each design value is stored as a point of the axis mapping below.'
                );
                const { table: rangeTable, tbody: rangeBody } =
                    createLabeledTable('fontinfo-range-table', [
                        '',
                        'Minimum',
                        'Default',
                        'Maximum'
                    ]);
                const rangeFields = ['min', 'default', 'max'] as const;
                for (const space of ['user', 'design'] as const) {
                    const row = document.createElement('tr');
                    const header = createEl(
                        'th',
                        undefined,
                        space === 'user' ? 'User value' : 'Design value'
                    );
                    header.scope = 'row';
                    row.appendChild(header);
                    for (const field of rangeFields) {
                        const cell = document.createElement('td');
                        const userValue = selectedAxis[field] as
                            number | undefined;
                        const value =
                            space === 'user'
                                ? userValue
                                : this.getAxisDesignspaceValue(
                                      selectedAxis,
                                      userValue
                                  );
                        const fieldLabel =
                            field === 'min'
                                ? 'minimum'
                                : field === 'max'
                                  ? 'maximum'
                                  : 'default';
                        cell.appendChild(
                            this.createMetricNumberInput({
                                value,
                                placeholder:
                                    space === 'design' &&
                                    userValue !== undefined &&
                                    !selectedAxis.map?.length
                                        ? `Same as ${formatAxisValue(userValue)}`
                                        : undefined,
                                ariaLabel: `${space === 'user' ? 'User' : 'Design'} ${fieldLabel}`,
                                dataField:
                                    space === 'user'
                                        ? `axes.${axisIndex}.${field}`
                                        : `axes.${axisIndex}.map.${field}`,
                                onCommit: (nextValue) =>
                                    tracked.withIndex((index) => {
                                        if (space === 'design') {
                                            this.commitAxisDesignspaceMapValue(
                                                index,
                                                field,
                                                nextValue
                                            );
                                        } else if (nextValue !== undefined) {
                                            this.commitAxisRangeValue(
                                                index,
                                                field,
                                                nextValue
                                            );
                                        }
                                    })
                            })
                        );
                        row.appendChild(cell);
                    }
                    rangeBody.appendChild(row);
                }
                range.fields.append(
                    rangeTable,
                    this.createHelperText(
                        'Without a mapping, design values equal user values. With a mapping, the default user value must be one of its points, or the font does not compile. An axis whose minimum equals its maximum is left out of the variable font.'
                    )
                );
                detail.appendChild(range.section);
                const optionsSection = this.createFontInfoSection('Options');
                optionsSection.fields.appendChild(
                    this.createCheckboxFieldEditor({
                        label: 'Hidden',
                        checked: Boolean(selectedAxis.hidden),
                        dataField: `axes.${axisIndex}.hidden`,
                        helperText:
                            'Sets the hidden flag in the fvar table, so apps don’t show a slider for this axis.',
                        onCommit: (checked) =>
                            tracked.withIndex((index) =>
                                this.commitAxisHiddenValue(index, checked)
                            )
                    })
                );
                detail.appendChild(optionsSection.section);
                const mapEditor = new AxisMapEditor({
                    axis: selectedAxis,
                    onCommit: (nextMap) =>
                        tracked.withIndex((index) =>
                            this.commitAxisMapValue(index, nextMap)
                        )
                });
                detail.appendChild(mapEditor.element);
            }
        });
    }
    private renderCustomOTValuesContent() {
        if (!this.customOTValuesFieldsContainer) return;
        const font = window.currentFontModel ?? undefined;
        if (!font) return;
        const customOTValues = (font.custom_ot_values ??
            {}) as Partial<Babelfont.CustomOTValues>;
        this.customOTValuesFieldsContainer.innerHTML = '';
        this.appendCustomOTGroups({
            container: this.customOTValuesFieldsContainer,
            customOTValues,
            dataFieldPrefix: 'custom_ot_values',
            onCommit: (key, nextValue) =>
                this.commitCustomOTValue(key, nextValue)
        });
    }
    private applyLocalNameFieldValue(
        key: FontNameFieldKey,
        nextValue: Babelfont.I18NDictionary
    ) {
        const font = window.currentFontModel;
        if (!font) return;
        const normalizedNextValue = normalizeLocalizedStringValue(nextValue);
        if (Object.keys(normalizedNextValue).length === 0) {
            if (font.names && key in font.names) delete font.names[key];
            return;
        }
        if (!font.names) font.names = {};
        font.names[key] = normalizedNextValue;
    }
    private commitNameFieldValue(
        key: FontNameFieldKey,
        nextValue: Babelfont.I18NDictionary
    ) {
        const font = window.currentFontModel;
        if (!font) return;
        const previousValue = normalizeLocalizedStringValue(font.names?.[key]);
        const normalizedNextValue = normalizeLocalizedStringValue(nextValue);
        if (areLocalizedStringValuesEqual(previousValue, normalizedNextValue)) {
            this.schedulePendingTabRefresh('names', () =>
                this.refreshVisibleTab('names')
            );
            return;
        }
        const isRemove = Object.keys(normalizedNextValue).length === 0;
        this.commitFontPathChange({
            label: 'Edit font name',
            path: ['names', key],
            remove: isRemove,
            oldValue:
                isRemove || Object.keys(previousValue).length > 0
                    ? { ...previousValue }
                    : undefined,
            newValue: isRemove ? undefined : { ...normalizedNextValue },
            applyLocal: () =>
                this.applyLocalNameFieldValue(key, normalizedNextValue),
            markDirtyKey: 'font-info-name',
            stampOperations: true,
            omitCallOptions: true,
            refresh: () =>
                this.schedulePendingTabRefresh('names', () =>
                    this.refreshVisibleTab('names')
                )
        });
    }
    /**
     * Override the deletion confirmation dialog for testing.
     * Pass `true` to auto-confirm, `false` to auto-cancel, `null` to restore the real dialog.
     */
    setDeleteConfirmationHandler(value: boolean | null): void {
        this._deleteConfirmationHandler = value;
    }
    private showDeleteConfirmDialog(
        message: string,
        callback: (confirmed: boolean) => void
    ): void {
        if (this._deleteConfirmationHandler !== null) {
            callback(this._deleteConfirmationHandler);
            return;
        }
        callback(window.confirm(message));
    }
    private commitFontPathChange(options: {
        label: string;
        path: (string | number)[];
        oldValue: unknown;
        newValue: unknown;
        applyLocal: () => void;
        remove?: boolean;
        markDirtyKey: string;
        refresh?: () => void;
        stampOperations?: boolean;
        omitCallOptions?: boolean;
    }) {
        this.commitMultipleFontPathChanges({
            label: options.label,
            changes: [
                {
                    op: options.remove ? 'remove' : 'set',
                    path: options.path,
                    oldValue: options.oldValue,
                    newValue: options.remove ? undefined : options.newValue
                }
            ],
            applyLocal: options.applyLocal,
            markDirtyKey: options.markDirtyKey,
            refresh: options.refresh,
            compileChangeSource: 'font-info',
            compileEditType: null,
            stampOperations: options.stampOperations,
            omitCallOptions: options.omitCallOptions
        });
    }
    private commitMultipleFontPathChanges(options: {
        label: string;
        changes: Array<{
            op?: 'set' | 'remove';
            path: (string | number)[];
            oldValue: unknown;
            newValue: unknown;
        }>;
        applyLocal: () => void;
        markDirtyKey: string;
        refresh?: () => void;
        compileChangeSource?: string | null;
        compileEditType?: string | null;
        stampOperations?: boolean;
        omitCallOptions?: boolean;
    }) {
        const bridge = window.patchSyncEngine as
            | (BridgeTransactionHost & {
                  applySyntheticChangeSet: (
                      label: string,
                      operations: Array<{
                          op: 'set' | 'remove';
                          path: (string | number)[];
                          oldValue: unknown;
                          newValue: unknown;
                          compileChangeSource?: string | null;
                          compileEditType?: string | null;
                      }>,
                      options?: {
                          compileChangeSource?: string | null;
                          compileEditType?: string | null;
                          ignoreRecordingSuppression?: boolean;
                      }
                  ) => void;
                  runWithoutRecording?: <T>(fn: () => T) => T;
                  captureYDocFontJson?: () => Record<string, unknown>;
              })
            | undefined;
        const isStation = options.label.includes('station');
        const compileChangeSource =
            options.compileChangeSource !== undefined
                ? options.compileChangeSource
                : isStation
                  ? 'station-topology'
                  : 'font-info';
        const compileEditType =
            options.compileEditType !== undefined
                ? options.compileEditType
                : isStation
                  ? 'station-topology'
                  : null;
        if (bridge) {
            let appliedLocal = false;
            try {
                runBridgeTransaction(
                    bridge,
                    options.label,
                    null,
                    {
                        compileChangeSource,
                        compileEditType
                    },
                    () => {
                        const operations = options.changes.map((c) =>
                            options.stampOperations
                                ? {
                                      op: c.op ?? ('set' as const),
                                      path: c.path,
                                      compileChangeSource,
                                      compileEditType,
                                      oldValue: c.oldValue,
                                      newValue: c.newValue
                                  }
                                : {
                                      op: c.op ?? ('set' as const),
                                      path: c.path,
                                      oldValue: c.oldValue,
                                      newValue: c.newValue
                                  }
                        );
                        if (options.omitCallOptions) {
                            bridge.applySyntheticChangeSet(
                                options.label,
                                operations
                            );
                        } else {
                            bridge.applySyntheticChangeSet(
                                options.label,
                                operations,
                                {
                                    compileChangeSource,
                                    compileEditType
                                }
                            );
                        }
                        if (bridge.runWithoutRecording) {
                            bridge.runWithoutRecording(() =>
                                options.applyLocal()
                            );
                        } else options.applyLocal();
                        appliedLocal = true;
                    }
                );
            } catch (error) {
                if (appliedLocal) this.restoreCurrentFontFromYDoc(bridge);
                reportRefusedEdit(error);
                options.refresh?.();
                return;
            }
        } else {
            options.applyLocal();
            const currentFont = window.fontManager?.currentFont;
            currentFont?.markDirty?.(options.markDirtyKey);
        }
        options.refresh?.();
    }
    private restoreCurrentFontFromYDoc(bridge: {
        captureYDocFontJson?: () => Record<string, unknown>;
    }): void {
        const currentFont = window.fontManager?.currentFont as
            | {
                  babelfontData?: unknown;
                  fontModel?: {
                      invalidateReverseComponentIndex?: () => void;
                  } | null;
                  syncJsonFromModel?: () => void;
              }
            | undefined;
        if (
            typeof bridge.captureYDocFontJson !== 'function' ||
            !currentFont?.babelfontData ||
            typeof currentFont.babelfontData !== 'object'
        )
            return;
        try {
            const restored = bridge.captureYDocFontJson();
            if (!restored || typeof restored !== 'object') return;
            const target = currentFont.babelfontData as Record<string, unknown>;
            for (const key of Object.keys(target)) {
                if (!Object.prototype.hasOwnProperty.call(restored, key))
                    delete target[key];
            }
            Object.assign(target, restored);
            currentFont.fontModel?.invalidateReverseComponentIndex?.();
            currentFont.syncJsonFromModel?.();
            window.dispatchEvent(new CustomEvent('fontModelSync'));
        } catch {
            // Best-effort rollback when endTransaction rejects.
        }
    }
    private getRecords(kind: 'station' | 'instance' | 'axis'): readonly any[] {
        const font = window.currentFontModel;
        return (
            (kind === 'station'
                ? font?.stations
                : kind === 'instance'
                  ? font?.instances
                  : font?.axes) ?? []
        );
    }
    private getRecord(
        kind: 'station' | 'instance' | 'axis',
        index: number
    ): any {
        return this.getRecords(kind)[index];
    }
    private commitRecordNameFieldValue(
        kind: 'station' | 'instance',
        index: number,
        nextValue: Babelfont.I18NDictionary
    ) {
        const record = this.getRecord(kind, index);
        if (!record) return;
        const previousValue = normalizeLocalizedStringValue(record.name);
        const normalizedNextValue = normalizeLocalizedStringValue(nextValue);
        const isStation = kind === 'station';
        const tab = isStation ? 'masters' : 'instances';
        if (areLocalizedStringValuesEqual(previousValue, normalizedNextValue)) {
            this.schedulePendingTabRefresh(tab, () =>
                this.refreshVisibleTab(tab)
            );
            return;
        }
        this.commitFontPathChange({
            label: isStation ? 'Edit station name' : 'Edit instance name',
            path: [tab, index, 'name'],
            oldValue: { ...previousValue },
            newValue: { ...normalizedNextValue },
            applyLocal: () => {
                const target = this.getRecord(kind, index);
                if (target) {
                    target.name =
                        normalizeLocalizedStringValue(normalizedNextValue);
                }
            },
            markDirtyKey: isStation
                ? 'font-info-station-name'
                : 'font-info-instance-name',
            refresh: () => this.refreshRecordSidebarItemSummary(tab, index)
        });
    }
    private commitRecordLocationValue(
        kind: 'station' | 'instance',
        index: number,
        axisTag: string,
        nextValue: number | undefined
    ) {
        const record = this.getRecord(kind, index);
        if (!record) return;
        const previousValue = record.location?.[axisTag];
        if (previousValue === nextValue) return;
        const isStation = kind === 'station';
        const tab = isStation ? 'masters' : 'instances';
        this.commitFontPathChange({
            label: isStation
                ? 'Edit station location'
                : 'Edit instance location',
            path: [tab, index, 'location', axisTag],
            oldValue: previousValue,
            newValue: nextValue,
            remove: nextValue === undefined,
            applyLocal: () => {
                const target = this.getRecord(kind, index);
                if (!target) return;
                if (nextValue === undefined) {
                    if (target.location) {
                        delete target.location[axisTag];
                        if (Object.keys(target.location).length === 0)
                            delete target.location;
                    }
                    return;
                }
                if (!target.location) target.location = {};
                target.location[axisTag] = nextValue;
            },
            markDirtyKey: isStation
                ? 'font-info-station-location'
                : 'font-info-instance-location',
            refresh: () => this.refreshRecordSidebarItemSummary(tab, index)
        });
    }
    private commitStationLocationValue(
        stationIndex: number,
        axisTag: string,
        nextValue: number | undefined
    ) {
        this.commitRecordLocationValue(
            'station',
            stationIndex,
            axisTag,
            nextValue
        );
    }
    private commitStationMetricValue(
        stationIndex: number,
        metricKey: string,
        nextValue: number
    ) {
        const station = this.getRecord('station', stationIndex);
        if (!station) return;
        const previousValue = station.metrics?.[metricKey];
        if (previousValue === nextValue) return;
        this.commitFontPathChange({
            label: 'Edit station metric',
            path: ['masters', stationIndex, 'metrics', metricKey],
            oldValue: previousValue,
            newValue: nextValue,
            applyLocal: () => {
                const target = this.getRecord('station', stationIndex);
                if (!target) return;
                if (!target.metrics) target.metrics = {};
                target.metrics[metricKey] = nextValue;
            },
            markDirtyKey: 'font-info-station-metric'
        });
    }
    private commitInstanceNameFieldValue(
        instanceIndex: number,
        nextValue: Babelfont.I18NDictionary
    ) {
        this.commitRecordNameFieldValue('instance', instanceIndex, nextValue);
    }
    private applyLocalInstanceFieldValue(
        instanceIndex: number,
        key: InstanceFieldKey,
        nextValue: string | boolean | undefined
    ) {
        const target = this.getRecord('instance', instanceIndex);
        if (!target) return;
        target[key] =
            nextValue === undefined && key === 'linked_style'
                ? undefined
                : nextValue;
    }
    private commitInstanceFieldValue(
        instanceIndex: number,
        key: InstanceFieldKey,
        nextValue: string | boolean | undefined
    ) {
        const instance = this.getRecord('instance', instanceIndex);
        if (!instance) return;
        const previousValue = instance[key];
        if (previousValue === nextValue) return;
        this.commitFontPathChange({
            label: 'Edit instance field',
            path: ['instances', instanceIndex, key],
            oldValue: previousValue,
            newValue: nextValue,
            remove: nextValue === undefined && key === 'linked_style',
            applyLocal: () =>
                this.applyLocalInstanceFieldValue(
                    instanceIndex,
                    key,
                    nextValue
                ),
            markDirtyKey: 'font-info-instance-field'
        });
    }
    private getDefaultAxisLocation(): Record<string, number> | undefined {
        const font = window.currentFontModel ?? undefined;
        const locationEntries = (font?.axes ?? [])
            .filter((axis) => axis.default !== undefined)
            .map((axis) => [axis.tag, axis.default as number] as const);
        if (locationEntries.length === 0) return undefined;
        return Object.fromEntries(locationEntries);
    }
    private getDefaultNewStationLocation(): Record<string, number> | undefined {
        const font = window.currentFontModel;
        const axisDefaults = this.getDefaultAxisLocation() ?? {};
        const stations = font?.stations ?? [];
        const lastStation = stations[stations.length - 1];
        const lastLocation = lastStation?.location;
        const normalizedLastLocation = lastLocation
            ? Object.fromEntries(
                  Object.entries(lastLocation).filter(
                      ([, value]) => typeof value === 'number'
                  ) as Array<[string, number]>
              )
            : undefined;
        if (
            !normalizedLastLocation ||
            Object.keys(normalizedLastLocation).length === 0
        ) {
            return Object.keys(axisDefaults).length > 0
                ? axisDefaults
                : undefined;
        }
        return {
            ...axisDefaults,
            ...normalizedLastLocation
        };
    }
    private async promptForNewStationLocation(): Promise<{
        location: Record<string, number>;
        name?: string;
        station?: Babelfont.Master;
    } | null> {
        const font = window.currentFontModel;
        const axes = plainRecords<Babelfont.Axis>(font?.axes).filter(
            (axis) => typeof axis?.tag === 'string'
        );
        if (axes.length === 0) return { location: {} };
        const defaultLocation = this.getDefaultNewStationLocation() ?? {};
        const defaultStationName = `Station ${(font?.stations?.length ?? 0) + 1}`;
        const metricTemplateStationId =
            font?.stations?.[this.selectedStationIndex]?.id;
        return await new Promise((resolve) => {
            const modal = document.createElement('div');
            modal.className =
                'matplotlib-modal fontinfo-station-location-modal active';
            modal.innerHTML = `
                <div class="matplotlib-modal-content fontinfo-station-location-modal-content">
                    <div class="matplotlib-modal-header">
                        <h3>New Station Location</h3>
                        <button type="button" class="matplotlib-modal-close" aria-label="Close">×</button>
                    </div>
                    <div class="matplotlib-modal-body fontinfo-station-location-modal-body">
                        <div class="fontinfo-station-location-description">
                            Adjust the designspace location for the new station before creating it.
                        </div>
                        <div class="fontinfo-station-location-rows"></div>
                        <div class="fontinfo-station-location-actions">
                            <button type="button" class="dialog-button fontinfo-station-location-inspect">Inspect…</button>
                            <button type="button" class="dialog-button fontinfo-station-location-cancel">Cancel</button>
                            <button type="button" class="dialog-button dialog-button-primary fontinfo-station-location-create">Create</button>
                        </div>
                    </div>
                </div>
            `;
            const rows = modal.querySelector(
                '.fontinfo-station-location-rows'
            ) as HTMLElement;
            const closeButton = modal.querySelector(
                '.matplotlib-modal-close'
            ) as HTMLButtonElement;
            const inspectButton = modal.querySelector(
                '.fontinfo-station-location-inspect'
            ) as HTMLButtonElement;
            const cancelButton = modal.querySelector(
                '.fontinfo-station-location-cancel'
            ) as HTMLButtonElement;
            const createButton = modal.querySelector(
                '.fontinfo-station-location-create'
            ) as HTMLButtonElement;
            const inputs = new Map<string, HTMLInputElement>();
            let activePreviewCleanup: (() => void) | null = null;
            let inspecting = false;
            const closeModal = (
                value: {
                    location: Record<string, number>;
                    name?: string;
                    station?: Babelfont.Master;
                } | null
            ): void => {
                activePreviewCleanup?.();
                activePreviewCleanup = null;
                escapeBinding?.release();
                escapeBinding = null;
                document.removeEventListener('keydown', onKeyDown, true);
                modal.remove();
                resolve(value);
            };
            const readLocation = (): Record<string, number> | null => {
                const nextLocation: Record<string, number> = {};
                for (const axis of axes) {
                    const input = inputs.get(axis.tag as string);
                    if (!input) continue;
                    const trimmedValue = input.value.trim();
                    if (!trimmedValue.length) continue;
                    const parsedValue = Number(trimmedValue);
                    if (!Number.isFinite(parsedValue)) {
                        input.focus();
                        input.select();
                        return null;
                    }
                    nextLocation[axis.tag as string] = parsedValue;
                }
                return nextLocation;
            };
            const readStationName = (): string =>
                nameInput.value.trim() || defaultStationName;
            const commit = (): void => {
                const nextLocation = readLocation();
                if (nextLocation === null) return;
                closeModal({
                    location: nextLocation,
                    name: readStationName()
                });
            };
            const inspect = async (): Promise<void> => {
                if (inspecting || !font) return;
                const nextLocation = readLocation();
                if (nextLocation === null) return;
                inspecting = true;
                inspectButton.disabled = true;
                createButton.disabled = true;
                beginLoadingCursor();
                let cloneHandle = 0;
                // Keep the FinalizationRegistry lifetime token strongly referenced
                // for as long as the preview panel is open; otherwise V8 GC of the
                // temporary root view created inside `computeFontDiff` closes
                // `cloneHandle` mid-inspection and lazy shape resolution returns [].
                let cloneLifetimeToken: object | null = null;
                const releaseClone = () => {
                    if (cloneHandle > 0) {
                        const h = cloneHandle;
                        cloneHandle = 0;
                        closeRustDoc(h);
                    }
                    cloneLifetimeToken = null;
                };
                try {
                    await window.fontManager?.hydrateAllLocalGlyphs?.();
                    if (
                        !modal.isConnected ||
                        window.currentFontModel !== font
                    ) {
                        return;
                    }
                    const gate = this.getStationTopologyGate();
                    if (!gate.allowed) {
                        throw new Error(
                            gate.reason ||
                                'Stations cannot be previewed or added until all glyphs are loaded.'
                        );
                    }
                    const liveHandle = font.docHandle;
                    if (liveHandle <= 0) {
                        throw new Error(
                            'Station preview is unavailable because the Rust font document is not loaded.'
                        );
                    }
                    const candidateStation = font.buildStationRecordForAdd({
                        location:
                            Object.keys(nextLocation).length > 0
                                ? nextLocation
                                : undefined,
                        metricTemplateStationId,
                        name: readStationName()
                    });
                    cloneHandle = copyRustDoc(liveHandle);
                    cloneLifetimeToken = retainRustDocHandle(cloneHandle);
                    const rustResult = runRustAddStation(cloneHandle, {
                        station: candidateStation
                    });
                    if (!rustResult) {
                        throw new Error(
                            'Station preview failed: Rust backend unavailable.'
                        );
                    }
                    const diff = computeFontDiff(liveHandle, cloneHandle, {
                        deferShapes: true
                    });
                    const previewHandle = cloneHandle;
                    const finishPreview = () => {
                        if (activePreviewCleanup === finishPreview) {
                            activePreviewCleanup = null;
                        }
                        releaseClone();
                    };
                    activePreviewCleanup = finishPreview;
                    openFontDiffPanel({
                        diff,
                        title: 'Preview New Station',
                        initialCategory: 'stations',
                        applyLabel: 'Create Station',
                        resolveDrawingShapes: (glyph, drawing) => {
                            if (cloneHandle > 0 && cloneLifetimeToken) {
                                resolveDrawingShapesOnDemand(
                                    liveHandle,
                                    previewHandle,
                                    glyph,
                                    drawing
                                );
                            }
                        },
                        onApply: () => {
                            finishPreview();
                            closeModal({
                                location: nextLocation,
                                name: readStationName(),
                                station: candidateStation
                            });
                        },
                        onClose: () => {
                            finishPreview();
                        }
                    });
                } catch (err) {
                    releaseClone();
                    if (window.currentFontModel === font) {
                        reportRefusedEdit(err);
                    }
                } finally {
                    endLoadingCursor();
                    inspecting = false;
                    if (modal.isConnected) {
                        inspectButton.disabled = false;
                        createButton.disabled = false;
                    }
                }
            };
            let escapeBinding: ModalEscapeBinding | null = null;
            const onKeyDown = (event: KeyboardEvent): void => {
                if (event.key === 'Enter') {
                    const target = event.target;
                    if (
                        target instanceof HTMLInputElement &&
                        modal.contains(target)
                    ) {
                        event.preventDefault();
                        commit();
                    }
                }
            };
            const nameRow = document.createElement('div');
            nameRow.className = 'fontinfo-station-location-row';
            const nameLabel = document.createElement('label');
            nameLabel.className = 'fontinfo-station-location-label';
            nameLabel.textContent = 'Name';
            nameLabel.htmlFor = 'fontinfo-master-location-name';
            const nameInput = document.createElement('input');
            nameInput.type = 'text';
            nameInput.id = 'fontinfo-master-location-name';
            nameInput.dataset.stationNameInput = 'true';
            nameInput.className =
                'localized-string-input localized-string-modal-input fontinfo-station-location-input';
            nameInput.value = defaultStationName;
            nameRow.appendChild(nameLabel);
            nameRow.appendChild(nameInput);
            rows.appendChild(nameRow);
            for (const axis of axes) {
                const row = document.createElement('div');
                row.className = 'fontinfo-station-location-row';
                const label = document.createElement('label');
                label.className = 'fontinfo-station-location-label';
                label.textContent =
                    (typeof axis.name === 'string'
                        ? axis.name
                        : axis.name?.dflt) ||
                    axis.tag ||
                    'Axis';
                label.htmlFor = `fontinfo-master-location-${axis.tag}`;
                const input = document.createElement('input');
                input.type = 'number';
                input.step = 'any';
                input.id = `fontinfo-master-location-${axis.tag}`;
                input.dataset.stationLocationAxis = axis.tag as string;
                input.className =
                    'localized-string-input localized-string-modal-input fontinfo-station-location-input';
                const defaultValue = defaultLocation[axis.tag as string];
                input.value =
                    typeof defaultValue === 'number'
                        ? String(defaultValue)
                        : '';
                row.appendChild(label);
                row.appendChild(input);
                rows.appendChild(row);
                inputs.set(axis.tag as string, input);
            }
            closeButton.addEventListener('click', () => closeModal(null));
            inspectButton.addEventListener('click', () => {
                void inspect();
            });
            cancelButton.addEventListener('click', () => closeModal(null));
            createButton.addEventListener('click', commit);
            modal.addEventListener('click', (event: MouseEvent) => {
                if (event.target === modal) closeModal(null);
            });
            escapeBinding = bindModalEscape(() => closeModal(null), {
                isOpen: () => modal.isConnected
            });
            document.addEventListener('keydown', onKeyDown, true);
            document.body.appendChild(modal);
            requestAnimationFrame(() => {
                inputs.values().next().value?.focus();
            });
        });
    }
    private createDefaultInstanceRecord(): Babelfont.Instance {
        const font = window.currentFontModel ?? undefined;
        const nextIndex = (font?.instances?.length ?? 0) + 1;
        return {
            id: generateStableId(),
            name: { dflt: `Instance ${nextIndex}` },
            location: this.getDefaultAxisLocation(),
            custom_names: {},
            variable: false
        };
    }
    private commitRecordListChange<
        T extends Babelfont.Master | Babelfont.Instance
    >(options: {
        kind: 'station' | 'instance';
        label: string;
        nextRecords: T[];
        cloneRecord: (record: T) => T;
        refresh: () => void;
    }) {
        const font = window.currentFontModel ?? undefined;
        if (!font) return;
        const isStation = options.kind === 'station';
        const currentList = (isStation ? font.stations : font.instances) as
            T[] | undefined;
        const previousRecords = plainRecords<T>(currentList).map(
            options.cloneRecord
        );
        const clonedNextRecords = plainRecords<T>(options.nextRecords).map(
            options.cloneRecord
        );
        this.commitFontPathChange({
            label: options.label,
            path: [isStation ? 'masters' : 'instances'],
            oldValue: previousRecords.length > 0 ? previousRecords : undefined,
            newValue: clonedNextRecords,
            applyLocal: () => {
                const liveFont = window.currentFontModel as any;
                if (!liveFont) return;
                if (isStation) {
                    liveFont.stations = clonedNextRecords.map(
                        options.cloneRecord
                    );
                } else liveFont.instances = clonedNextRecords;
            },
            markDirtyKey: isStation
                ? 'font-info-stations-list'
                : 'font-info-instances-list',
            refresh: options.refresh
        });
    }
    private commitStationsListChange(
        label: string,
        nextStations: Babelfont.Master[]
    ) {
        this.commitRecordListChange({
            kind: 'station',
            label,
            nextRecords: nextStations,
            cloneRecord: cloneStationRecord,
            refresh: () => {
                this.forceRefreshVisibleStationsContent();
                void (
                    window.glyphCanvas as
                        | {
                              updatePropertiesUI?: (options?: {
                                  skipAutoSelectMatchingDrawing?: boolean;
                              }) => Promise<void>;
                          }
                        | undefined
                )?.updatePropertiesUI?.({
                    skipAutoSelectMatchingDrawing: true
                });
            }
        });
    }
    /**
     * Re-interpolates all glyph drawings that are bound to the given station ID.
     * Delegates to OutlineEditor.reinterpolateAllDrawingsForStation which fires
     * all interpolation requests concurrently (O(1) worker latency instead of
     * O(N)) and applies all results in a single synchronous pass.
     *
     */
    private async reinterpolateDrawingsForStation(
        stationId: string
    ): Promise<void> {
        const font = window.currentFontModel;
        const modelStation = font?.findStation(stationId);
        if (!modelStation) return;
        await modelStation.reinterpolateDrawings();
    }
    private stationTopologyGateSignature(gate: StationTopologyGate): string {
        return gate.allowed
            ? 'allowed'
            : `${gate.canReopenWithAllGlyphs === true}:${gate.reason || ''}`;
    }
    private getStationTopologyGate(): StationTopologyGate {
        const font = window.currentFontModel as
            | { getStationTopologyGate?: () => StationTopologyGate }
            | null
            | undefined;
        return font?.getStationTopologyGate?.() ?? { allowed: true };
    }
    private assertAxisTopologyAllowed(): boolean {
        const gate = this.getStationTopologyGate();
        if (gate.allowed) return true;
        reportRefusedEdit(
            new Error(
                gate.reason ||
                    'Axes cannot be deleted, reordered, or renamed while glyphs are loaded on demand. Reopen the font with all glyphs loaded first.'
            )
        );
        return false;
    }
    private createStationTopologyBlockedNotice(
        reason: string,
        canReopenWithAllGlyphs: boolean
    ): HTMLElement {
        const notice = document.createElement('div');
        notice.className = 'fontinfo-stations-blocked-notice';
        notice.setAttribute('data-fontinfo-stations-blocked', 'true');
        const text = document.createElement('div');
        text.className = 'localized-string-helper';
        text.textContent = reason;
        notice.appendChild(text);
        if (canReopenWithAllGlyphs) {
            const reopen = document.createElement('button');
            reopen.type = 'button';
            reopen.className = 'dialog-button';
            reopen.setAttribute(
                'data-fontinfo-list-action',
                'stations-reopen-all-glyphs'
            );
            reopen.textContent = 'Reopen with all glyphs';
            reopen.addEventListener('click', async () => {
                reopen.disabled = true;
                try {
                    await window.cloudPlugin?.reopenWithAllGlyphs?.();
                } catch (error) {
                    console.error('Reopen with all glyphs failed:', error);
                    text.textContent =
                        error instanceof Error ? error.message : String(error);
                    reopen.disabled = false;
                }
            });
            notice.appendChild(reopen);
        }
        return notice;
    }
    private async addStationRecord() {
        if (this.addStationModalOpen) return;
        const font = window.currentFontModel;
        if (!font || typeof font.addStation !== 'function') return;
        this.addStationModalOpen = true;
        try {
            const promptResult = await this.promptForNewStationLocation();
            if (promptResult === null) return;
            const {
                location: requestedLocation,
                name: requestedName,
                station: previewedStation
            } = promptResult;
            if (window.currentFontModel !== font) return;
            const gate = this.getStationTopologyGate();
            if (!gate.allowed) {
                reportRefusedEdit(
                    new Error(
                        gate.reason ||
                            'Stations cannot be added to this font right now.'
                    )
                );
                return;
            }
            try {
                const metricTemplateStationId =
                    font.stations?.[this.selectedStationIndex]?.id;
                const createdStation = await font.addStation(
                    previewedStation,
                    previewedStation
                        ? undefined
                        : {
                              location:
                                  Object.keys(requestedLocation).length > 0
                                      ? requestedLocation
                                      : undefined,
                              metricTemplateStationId,
                              name: requestedName
                          }
                );
                if (window.currentFontModel !== font) return;
                const stationsAfter = font.stations ?? [];
                const selectedStationIndex = createdStation
                    ? stationsAfter.findIndex(
                          (station) => station.id === createdStation.id
                      )
                    : stationsAfter.length - 1;
                this.selectedStationIndex = Math.max(0, selectedStationIndex);
                this.selectedStationIndices = new Set([
                    this.selectedStationIndex
                ]);
                this.forceRefreshVisibleStationsContent();
            } catch (err) {
                // A refused station edit changed nothing; show why.
                reportRefusedEdit(err);
            }
        } finally {
            this.addStationModalOpen = false;
        }
    }
    private formatRecordRemovalDisplayName(
        record: { name?: unknown; tag?: string } | undefined,
        fallbackLabel: string
    ): string {
        const n = record?.name;
        if (typeof n === 'string') return n;
        if (n && typeof n === 'object' && 'dflt' in n)
            return (n as { dflt: string }).dflt;
        return record?.tag ?? fallbackLabel;
    }
    private confirmRemoveSelectedRecords<
        T extends { name?: unknown; tag?: string }
    >(options: {
        records: readonly T[];
        selectedIndices: Set<number>;
        singularLabel: string;
        pluralLabel: string;
        fallbackPrefix: string;
        suffix?: string;
        onConfirm: (
            indicesToRemove: Set<number>,
            nextSelection: { primary: number; indices: Set<number> }
        ) => void | Promise<void>;
    }): void {
        const { records } = options;
        if (records.length === 0) return;
        const indicesToRemove = new Set(
            [...options.selectedIndices].filter((i) => i < records.length)
        );
        if (indicesToRemove.size === 0) return;
        const names = [...indicesToRemove]
            .sort((a, b) => a - b)
            .map((i) =>
                this.formatRecordRemovalDisplayName(
                    records[i],
                    `${options.fallbackPrefix} ${i + 1}`
                )
            )
            .join(', ');
        const count = indicesToRemove.size;
        const suffix = options.suffix ? ` ${options.suffix}` : '';
        const message =
            count === 1
                ? `Delete ${options.singularLabel} “${names}”?${suffix}`
                : `Delete ${count} ${options.pluralLabel} (${names})?${suffix}`;
        const remainingCount = Math.max(0, records.length - count);
        const primary = 0;
        const nextSelection = {
            primary,
            indices: remainingCount > 0 ? new Set([primary]) : new Set<number>()
        };
        const fontBefore = window.currentFontModel;
        this.showDeleteConfirmDialog(message, (confirmed) => {
            if (!confirmed || window.currentFontModel !== fontBefore) return;
            void options.onConfirm(indicesToRemove, nextSelection);
        });
    }
    private removeSelectedStationRecord() {
        const font = window.currentFontModel;
        const stations = font?.stations ?? [];
        this.confirmRemoveSelectedRecords({
            records: stations,
            selectedIndices: this.selectedStationIndices,
            singularLabel: 'station',
            pluralLabel: 'stations',
            fallbackPrefix: 'Station',
            suffix: 'This will also remove its drawings from all glyphs.',
            onConfirm: async (indicesToRemove, nextSelection) => {
                if (window.currentFontModel !== font) return;
                const stationIds = [...indicesToRemove]
                    .map((i) => (stations[i] as any)?.id as string | undefined)
                    .filter((id): id is string => typeof id === 'string');
                if (typeof font?.removeStationsByIds !== 'function') return;
                try {
                    await font.removeStationsByIds(stationIds);
                } catch (error) {
                    if (window.currentFontModel !== font) return;
                    // A refused removal changed nothing, so the selection stays
                    // where it was; show why.
                    reportRefusedEdit(error);
                    this.forceRefreshVisibleStationsContent();
                    return;
                }
                if (window.currentFontModel !== font) return;
                this.selectedStationIndex = nextSelection.primary;
                this.selectedStationIndices = nextSelection.indices;
                this.forceRefreshVisibleStationsContent();
            }
        });
    }
    private reorderRecordList<T>(
        items: T[],
        fromIndex: number,
        insertionIndex: number
    ): number | null {
        if (
            fromIndex < 0 ||
            fromIndex >= items.length ||
            insertionIndex < 0 ||
            insertionIndex > items.length
        )
            return null;
        const [moved] = items.splice(fromIndex, 1);
        if (!moved) return null;
        const adjustedTargetIndex =
            fromIndex < insertionIndex ? insertionIndex - 1 : insertionIndex;
        if (adjustedTargetIndex === fromIndex) return null;
        items.splice(adjustedTargetIndex, 0, moved);
        return adjustedTargetIndex;
    }
    private reorderClonedRecords<T>(
        source: readonly object[] | undefined,
        clone: (item: T) => T,
        fromIndex: number,
        insertionIndex: number,
        setSelectedIndex: (index: number) => void,
        commit: (nextItems: T[]) => void
    ): void {
        const items = plainRecords<T>(source).map(clone);
        const adjustedTargetIndex = this.reorderRecordList(
            items,
            fromIndex,
            insertionIndex
        );
        if (adjustedTargetIndex === null) return;
        setSelectedIndex(adjustedTargetIndex);
        commit(items);
    }
    private reorderStationsList(fromIndex: number, insertionIndex: number) {
        this.reorderClonedRecords(
            window.currentFontModel?.stations,
            cloneStationRecord,
            fromIndex,
            insertionIndex,
            (index) => {
                this.selectedStationIndex = index;
                this.selectedStationIndices = new Set([index]);
            },
            (stations) =>
                this.commitStationsListChange('Reorder stations', stations)
        );
    }
    private commitInstancesListChange(
        label: string,
        nextInstances: Babelfont.Instance[]
    ) {
        this.commitRecordListChange({
            kind: 'instance',
            label,
            nextRecords: nextInstances,
            cloneRecord: cloneInstanceRecord,
            refresh: () => this.refreshVisibleTab('instances', { force: true })
        });
    }
    private addInstanceRecord() {
        const font = window.currentFontModel ?? undefined;
        if (!font) return;
        const nextInstances = [
            ...plainRecords<Babelfont.Instance>(font.instances).map(
                cloneInstanceRecord
            ),
            this.createDefaultInstanceRecord()
        ];
        this.selectedInstanceIndex = nextInstances.length - 1;
        this.selectedInstanceIndices = new Set([this.selectedInstanceIndex]);
        this.commitInstancesListChange('Add instance', nextInstances);
    }
    private removeSelectedInstanceRecord() {
        const instances = window.currentFontModel?.instances ?? [];
        this.confirmRemoveSelectedRecords({
            records: instances,
            selectedIndices: this.selectedInstanceIndices,
            singularLabel: 'instance',
            pluralLabel: 'instances',
            fallbackPrefix: 'Instance',
            onConfirm: (indicesToRemove, nextSelection) => {
                const nextInstances = plainRecords<Babelfont.Instance>(
                    instances
                )
                    .map(cloneInstanceRecord)
                    .filter((_, i) => !indicesToRemove.has(i));
                this.selectedInstanceIndex = nextSelection.primary;
                this.selectedInstanceIndices = nextSelection.indices;
                this.commitInstancesListChange(
                    'Remove instance',
                    nextInstances
                );
            }
        });
    }
    private reorderInstancesList(fromIndex: number, insertionIndex: number) {
        this.reorderClonedRecords(
            window.currentFontModel?.instances,
            cloneInstanceRecord,
            fromIndex,
            insertionIndex,
            (index) => {
                this.selectedInstanceIndex = index;
                this.selectedInstanceIndices = new Set([index]);
            },
            (instances) =>
                this.commitInstancesListChange('Reorder instances', instances)
        );
    }
    // ── Axes list operations ──────────────────────────────────────────────────
    private applyLocalAxesList(nextAxes: Babelfont.Axis[]) {
        const font = window.currentFontModel as any;
        if (!font) return;
        font.axes = nextAxes;
    }
    private commitAxesListChange(label: string, nextAxes: Babelfont.Axis[]) {
        const font = window.currentFontModel ?? undefined;
        if (!font) return;
        if (!this.assertAxisTopologyAllowed()) {
            this.forceRefreshVisibleAxesContent();
            return;
        }
        const previousAxes = plainRecords<Babelfont.Axis>(font.axes).map(
            cloneAxisRecord
        );
        const clonedNextAxes =
            plainRecords<Babelfont.Axis>(nextAxes).map(cloneAxisRecord);
        const axisRuleRemap = collectAxisRulesRemapChanges(
            font,
            previousAxes,
            clonedNextAxes
        );
        this.commitMultipleFontPathChanges({
            label,
            changes: [
                {
                    path: ['axes'],
                    oldValue:
                        previousAxes.length > 0 ? previousAxes : undefined,
                    newValue: clonedNextAxes
                },
                ...axisRuleRemap.changes
            ],
            applyLocal: () => {
                this.applyLocalAxesList(clonedNextAxes);
                if (axisRuleRemap.changes.length > 0)
                    axisRuleRemap.applyLocal();
            },
            markDirtyKey: 'font-info-axes-list',
            refresh: () => this.refreshAxesTabAndCanvas()
        });
    }
    private refreshAxesTabAndCanvas(options?: {
        axisIndex?: number;
        refreshAxes?: boolean;
        refreshStations?: boolean;
    }) {
        if (options?.axisIndex !== undefined)
            this.refreshAxisSidebarItemSummary(options.axisIndex);
        if (options?.refreshAxes !== false)
            this.forceRefreshVisibleAxesContent();
        if (options?.refreshStations) this.forceRefreshVisibleStationsContent();
        void window.glyphCanvas?.axesManager?.updateAxesUI?.();
    }
    private async addAxisRecord() {
        if (this.addAxisModalOpen) return;
        const font = window.currentFontModel;
        if (!font) return;
        this.addAxisModalOpen = true;
        try {
            const gate = this.getStationTopologyGate();
            const result = await openAddAxisDialog({
                font: this.buildAxisDialogFont(font),
                blockedNotice: gate.allowed
                    ? null
                    : this.createStationTopologyBlockedNotice(
                          gate.reason ||
                              'Stations cannot be added to this font right now.',
                          gate.canReopenWithAllGlyphs === true
                      ),
                onInspect: async (inspectKind, model) => {
                    beginLoadingCursor();
                    let loadingCursorActive = true;
                    const releaseLoadingCursor = () => {
                        if (!loadingCursorActive) return;
                        loadingCursorActive = false;
                        endLoadingCursor();
                    };
                    let cloneHandle: number | null = null;
                    let cloneLifetimeToken: object | null = null;
                    const releaseClone = () => {
                        if (cloneHandle !== null && cloneHandle > 0) {
                            closeRustDoc(cloneHandle);
                            cloneHandle = null;
                        }
                        cloneLifetimeToken = null;
                    };
                    try {
                        await (
                            window as any
                        ).fontManager?.hydrateAllLocalGlyphs?.();
                        if (window.currentFontModel !== font) return 'close';
                        if (inspectKind === 'with-stations') {
                            const inspectGate = this.getStationTopologyGate();
                            if (!inspectGate.allowed) {
                                reportRefusedEdit(
                                    new Error(
                                        inspectGate.reason ||
                                            'Stations cannot be added to this font right now.'
                                    )
                                );
                                return 'close';
                            }
                        }
                        const liveHandle = font.docHandle;
                        if (liveHandle <= 0) {
                            reportRefusedEdit(
                                new Error(
                                    'Inspect requires a Rust-backed font document.'
                                )
                            );
                            return 'close';
                        }
                        cloneHandle = copyRustDoc(liveHandle);
                        if (cloneHandle <= 0) {
                            reportRefusedEdit(
                                new Error(
                                    'Failed to create a copy-on-write font preview.'
                                )
                            );
                            return 'close';
                        }
                        cloneLifetimeToken = retainRustDocHandle(cloneHandle);
                        let request: RustAddAxisRequest;
                        let stationCount = 0;
                        if (inspectKind === 'axis-only') {
                            request = {
                                axis: model.axisRecord(false),
                                existingValue: model.existingAt,
                                copies: []
                            };
                        } else {
                            const built = model.buildPlan(
                                plainRecords<Babelfont.Axis>(font.axes),
                                plainRecords<Babelfont.Master>(font.stations),
                                plainRecords<Babelfont.Instance>(
                                    font.instances
                                ),
                                () => generateStableId()
                            );
                            stationCount = built.stationCount;
                            request = {
                                axis: built.plan.axes[
                                    built.plan.axes.length - 1
                                ],
                                existingValue: built.plan.existingValue,
                                copies: built.plan.copies.map((c) => ({
                                    sourceStationId: c.sourceMasterId,
                                    newStationId: c.newMasterId,
                                    value: c.value
                                })),
                                copyKerning: model.copyKerning,
                                copyFreeDrawings:
                                    built.plan.copyIntermediateLayers,
                                copyInstances: model.copyInstances,
                                masters: built.plan.masters,
                                instances: built.plan.instances
                            };
                        }
                        const previewResult = runRustAddAxis(
                            cloneHandle,
                            request
                        );
                        if (!previewResult) {
                            reportRefusedEdit(
                                new Error(
                                    'Add Axis preview failed: Rust backend unavailable.'
                                )
                            );
                            releaseClone();
                            return 'close';
                        }
                        const diff = computeFontDiff(liveHandle, cloneHandle, {
                            deferShapes: true
                        });
                        releaseLoadingCursor();
                        const activeCloneHandle = cloneHandle;
                        return await new Promise<'apply' | 'close'>(
                            (resolveInspect) => {
                                let settled = false;
                                const finish = (
                                    decision: 'apply' | 'close'
                                ) => {
                                    if (settled) return;
                                    settled = true;
                                    void cloneLifetimeToken;
                                    releaseClone();
                                    resolveInspect(decision);
                                };
                                const axisTitle =
                                    model.name.trim() || model.tag;
                                openFontDiffPanel({
                                    diff,
                                    title: `Preview New Axis: ${axisTitle} (${model.tag})`,
                                    initialCategory:
                                        stationCount > 0
                                            ? 'stations'
                                            : 'fontInfo',
                                    applyLabel:
                                        stationCount > 0
                                            ? `Add Axis & ${stationCount} ${stationCount === 1 ? 'Station' : 'Stations'}`
                                            : 'Add Axis',
                                    resolveDrawingShapes: (glyph, drawing) => {
                                        resolveDrawingShapesOnDemand(
                                            liveHandle,
                                            activeCloneHandle,
                                            glyph,
                                            drawing
                                        );
                                    },
                                    onApply: () => finish('apply'),
                                    onClose: () => finish('close')
                                });
                            }
                        );
                    } catch (error) {
                        releaseClone();
                        reportRefusedEdit(error);
                        return 'close';
                    } finally {
                        releaseLoadingCursor();
                    }
                }
            });
            if (result.kind === 'cancel' || window.currentFontModel !== font)
                return;
            const axisCount = (font.axes ?? []).length;
            if (result.kind === 'axis-only') {
                this.commitNewAxis(
                    result.model.axisRecord(false),
                    result.model.existingAt
                );
                return;
            }
            const postGate = this.getStationTopologyGate();
            if (!postGate.allowed) {
                reportRefusedEdit(
                    new Error(
                        postGate.reason ||
                            'Stations cannot be added to this font right now.'
                    )
                );
                return;
            }
            const { plan, stationCount } = result.model.buildPlan(
                plainRecords<Babelfont.Axis>(font.axes),
                plainRecords<Babelfont.Master>(font.stations),
                plainRecords<Babelfont.Instance>(font.instances),
                () => generateStableId()
            );
            try {
                await font.addAxisWithStationCopies(
                    plan,
                    `Add ${result.model.name.trim()} axis with ${stationCount} station${stationCount === 1 ? '' : 's'}`
                );
            } catch (error) {
                // A refused edit added neither the axis nor the stations.
                reportRefusedEdit(error);
                return;
            }
            if (window.currentFontModel !== font) return;
            this.selectedAxisIndex = axisCount;
            this.selectedAxisIndices = new Set([axisCount]);
            this.refreshAxesTabAndCanvas({ refreshStations: true });
        } finally {
            this.addAxisModalOpen = false;
        }
    }
    /** What the Add axis dialog needs to know about the open font. */
    private buildAxisDialogFont(font: BabelfontModelFont): AxisDialogFont {
        const axes = plainRecords<Babelfont.Axis>(font.axes);
        const stations = plainRecords<Babelfont.Master>(font.stations).map(
            (station) => ({
                id: station.id,
                name:
                    (typeof station.name === 'string'
                        ? station.name
                        : station.name?.dflt) || 'Station',
                location: Object.fromEntries(
                    Object.entries(station.location ?? {}).map(
                        ([tag, value]) => [tag, Number(value)]
                    )
                )
            })
        );
        const defaultStation = findDefaultStation(axes, stations);
        let braceGlyphCount = 0;
        let freeDrawingCount = 0;
        const glyphs = font.glyphs ?? [];
        for (const glyph of glyphs) {
            const braces = (glyph.drawings ?? []).filter(
                (drawing) =>
                    !drawing.is_background &&
                    Object.keys(drawing.location ?? {}).length > 0
            ).length;
            if (braces) {
                braceGlyphCount += 1;
                freeDrawingCount += braces;
            }
        }
        return {
            axes: axes.map((axis) => ({
                tag: axis.tag,
                name:
                    (typeof axis.name === 'string'
                        ? axis.name
                        : axis.name?.dflt) || axis.tag
            })),
            masters: stations,
            defaultStationId: defaultStation?.id ?? '',
            glyphCount: glyphs.length,
            braceGlyphCount,
            freeDrawingCount,
            instanceCount: (font.instances ?? []).length
        };
    }
    /** Adds an axis on its own; stations and instances sit at `designspaceValue` on it. */
    private commitNewAxis(newAxis: Babelfont.Axis, designspaceValue: number) {
        const font = window.currentFontModel ?? undefined;
        if (!font) return;
        const nextAxes = [
            ...plainRecords<Babelfont.Axis>(font.axes).map(cloneAxisRecord),
            newAxis
        ];
        this.selectedAxisIndex = nextAxes.length - 1;
        this.selectedAxisIndices = new Set([this.selectedAxisIndex]);
        const previousAxes = plainRecords<Babelfont.Axis>(font.axes).map(
            cloneAxisRecord
        );
        const clonedNextAxes =
            plainRecords<Babelfont.Axis>(nextAxes).map(cloneAxisRecord);
        const tag = newAxis.tag;
        const changes: Array<{
            path: (string | number)[];
            oldValue: unknown;
            newValue: unknown;
        }> = [
            {
                path: ['axes'],
                oldValue: previousAxes.length > 0 ? previousAxes : undefined,
                newValue: clonedNextAxes
            }
        ];
        const recordGroups: ReadonlyArray<{
            pathKey: 'masters' | 'instances';
            listKey: 'stations' | 'instances';
        }> = [
            { pathKey: 'masters', listKey: 'stations' },
            { pathKey: 'instances', listKey: 'instances' }
        ];
        for (const { pathKey, listKey } of recordGroups) {
            ((font as any)[listKey] ?? []).forEach(
                (
                    record: { location?: Record<string, number> },
                    index: number
                ) => {
                    const prevLoc = { ...(record.location ?? {}) };
                    changes.push({
                        path: [pathKey, index, 'location'],
                        oldValue:
                            Object.keys(prevLoc).length > 0
                                ? prevLoc
                                : undefined,
                        newValue: { ...prevLoc, [tag]: designspaceValue }
                    });
                }
            );
        }
        this.commitMultipleFontPathChanges({
            label: `Add ${typeof newAxis.name === 'string' ? newAxis.name : newAxis.name?.dflt || tag} axis`,
            changes,
            applyLocal: () => {
                this.applyLocalAxesList(clonedNextAxes);
                const liveFont = window.currentFontModel as any;
                for (const { listKey } of recordGroups) {
                    liveFont?.[listKey]?.forEach((record: any) => {
                        record.location = {
                            ...(record.location ?? {}),
                            [tag]: designspaceValue
                        };
                    });
                }
            },
            markDirtyKey: 'font-info-axes-list',
            refresh: () => this.refreshAxesTabAndCanvas()
        });
    }
    private collectAxisLocationRewrites(
        font: typeof window.currentFontModel | null | undefined,
        rewriteLocation: (
            oldLoc: Record<string, number>
        ) => Record<string, number> | null | undefined,
        changes: Array<{
            op?: 'set' | 'remove';
            path: (string | number)[];
            oldValue: unknown;
            newValue?: unknown;
        }>,
        locationMutations: Array<() => void>,
        skipLayerKeys?: ReadonlySet<string>
    ): void {
        type LiveLocationTarget = {
            location?: Record<string, number>;
            data?: { location?: Record<string, number> };
        };
        const recordLocationRewrite = (
            rawLocation: unknown,
            path: (string | number)[],
            applyLiveMutation: (
                nextLoc: Record<string, number> | undefined
            ) => void
        ): void => {
            const loc = rawLocation as Record<string, number> | undefined;
            if (!loc || typeof loc !== 'object' || Array.isArray(loc)) return;
            const oldLoc = cloneJsonValue(loc);
            const nextLoc = rewriteLocation(oldLoc);
            if (nextLoc === null) return;
            changes.push(
                nextLoc === undefined
                    ? {
                          op: 'remove',
                          path,
                          oldValue: oldLoc,
                          newValue: undefined
                      }
                    : {
                          op: 'set',
                          path,
                          oldValue: oldLoc,
                          newValue: nextLoc
                      }
            );
            locationMutations.push(() => applyLiveMutation(nextLoc));
        };
        const collectCollection = (
            items: Array<{ location?: unknown }> | undefined,
            pathKey: 'masters' | 'instances',
            modelKey: 'stations' | 'instances'
        ): void => {
            (items ?? []).forEach((item, index) => {
                recordLocationRewrite(
                    item.location,
                    [pathKey, index, 'location'],
                    (nextLoc) => {
                        const liveItem = (
                            window.currentFontModel as
                                | {
                                      stations?: LiveLocationTarget[];
                                      instances?: LiveLocationTarget[];
                                  }
                                | undefined
                        )?.[modelKey]?.[index];
                        if (liveItem) {
                            setOrClearLocation(
                                liveItem,
                                nextLoc === undefined
                                    ? undefined
                                    : cloneJsonValue(nextLoc)
                            );
                        }
                    }
                );
            });
        };
        collectCollection(font?.stations, 'masters', 'stations');
        collectCollection(font?.instances, 'instances', 'instances');
        for (const glyph of font?.glyphs ?? []) {
            const glyphName = glyph?.name;
            if (typeof glyphName !== 'string' || !glyphName) continue;
            for (const layer of readRawGlyphLayers(glyph)) {
                const layerId = layer?.id;
                if (
                    typeof layerId !== 'string' ||
                    !layerId ||
                    !isFreeFloatingLayerRecord(layer)
                )
                    continue;
                if (skipLayerKeys?.has(`${glyphName}\u0000${layerId}`))
                    continue;
                recordLocationRewrite(
                    layer.location,
                    ['glyphs', glyphName, 'layers', layerId, 'location'],
                    (nextLoc) => {
                        const liveLayer =
                            (
                                window.currentFontModel
                                    ?.findGlyph?.(glyphName)
                                    ?.findDrawingById?.(layerId) as
                                    | {
                                          data?: {
                                              location?: Record<string, number>;
                                          };
                                      }
                                    | null
                                    | undefined
                            )?.data ?? layer;
                        if (!liveLayer) return;
                        if (nextLoc !== undefined)
                            liveLayer.location = cloneJsonValue(nextLoc);
                        else delete liveLayer.location;
                    }
                );
            }
        }
    }
    private hydrateLocalSparseFontIfNeeded(): Promise<boolean> | null {
        if (!(
            window.fontManager?.usesLocalSparseHydration?.() ??
            window.fontManager?.isLocalSparseFont?.()
        ))
            return null;
        const fontBefore = window.currentFontModel;
        return Promise.resolve(
            window.fontManager.hydrateAllLocalGlyphs?.()
        ).then(() => window.currentFontModel === fontBefore);
    }
    private async removeSelectedAxisRecord() {
        const selectedTags = new Set(
            [...this.selectedAxisIndices].map(
                (index) => this.getRecord('axis', index)?.tag
            )
        );
        const hydration = this.hydrateLocalSparseFontIfNeeded();
        if (hydration && !(await hydration)) return;
        const font = window.currentFontModel ?? undefined;
        const axes = font?.axes ?? [];
        if (axes.length === 0 || !this.assertAxisTopologyAllowed()) return;
        this.confirmRemoveSelectedRecords({
            records: axes,
            selectedIndices: new Set(
                [...axes.keys()].filter((i) => selectedTags.has(axes[i].tag))
            ),
            singularLabel: 'axis',
            pluralLabel: 'axes',
            fallbackPrefix: 'Axis',
            onConfirm: (indicesToRemove, nextSelection) => {
                if (window.currentFontModel !== font) return;
                if (!this.assertAxisTopologyAllowed()) return;
                const removedTags = [...indicesToRemove]
                    .map((i) => axes[i]?.tag)
                    .filter((t): t is string => typeof t === 'string');
                const previousAxes =
                    plainRecords<Babelfont.Axis>(axes).map(cloneAxisRecord);
                const clonedNextAxes = previousAxes.filter(
                    (_, i) => !indicesToRemove.has(i)
                );
                this.selectedAxisIndex = nextSelection.primary;
                this.selectedAxisIndices = nextSelection.indices;
                const removedTagSet = new Set(removedTags);
                const changes: Array<{
                    op?: 'set' | 'remove';
                    path: (string | number)[];
                    oldValue: unknown;
                    newValue: unknown;
                }> = [
                    {
                        path: ['axes'],
                        oldValue:
                            previousAxes.length > 0 ? previousAxes : undefined,
                        newValue: clonedNextAxes
                    }
                ];
                const locationMutations: Array<() => void> = [];
                const axisRuleRemap = font
                    ? collectAxisRulesRemapChanges(
                          font,
                          previousAxes,
                          clonedNextAxes
                      )
                    : {
                          changes: [],
                          removedLayerKeys: new Set<string>(),
                          applyLocal: () => {}
                      };
                this.collectAxisLocationRewrites(
                    font,
                    (oldLoc) => {
                        if (!removedTags.some((tag) => tag in oldLoc))
                            return null;
                        const restLoc: Record<string, number> = {};
                        for (const [k, v] of Object.entries(oldLoc)) {
                            if (!removedTagSet.has(k)) restLoc[k] = v;
                        }
                        return Object.keys(restLoc).length > 0
                            ? restLoc
                            : undefined;
                    },
                    changes,
                    locationMutations,
                    axisRuleRemap.removedLayerKeys
                );
                // Drop location rewrites for variation layers being removed atomically.
                const filteredChanges =
                    axisRuleRemap.removedLayerKeys.size > 0
                        ? changes.filter(
                              (c) =>
                                  !(
                                      c.path[0] === 'glyphs' &&
                                      c.path[2] === 'layers' &&
                                      axisRuleRemap.removedLayerKeys.has(
                                          `${String(c.path[1])}\u0000${String(c.path[3])}`
                                      )
                                  )
                          )
                        : changes;
                filteredChanges.push(...axisRuleRemap.changes);
                this.commitMultipleFontPathChanges({
                    label: 'Remove axis',
                    changes: filteredChanges,
                    applyLocal: () => {
                        this.applyLocalAxesList(clonedNextAxes);
                        axisRuleRemap.applyLocal();
                        for (const mutate of locationMutations) mutate();
                    },
                    markDirtyKey: 'font-info-axes-list',
                    refresh: () => this.refreshAxesTabAndCanvas()
                });
            }
        });
    }
    private async reorderAxesList(fromIndex: number, insertionIndex: number) {
        const axisOrder = () =>
            this.getRecordListStructureSignature(
                window.currentFontModel?.axes,
                'tag'
            );
        const orderBefore = axisOrder();
        const hydration = this.hydrateLocalSparseFontIfNeeded();
        if (hydration && !(await hydration)) return;
        if (axisOrder() !== orderBefore) return;
        if (!this.assertAxisTopologyAllowed()) return;
        this.reorderClonedRecords(
            window.currentFontModel?.axes,
            cloneAxisRecord,
            fromIndex,
            insertionIndex,
            (index) => {
                this.selectedAxisIndex = index;
                this.selectedAxisIndices = new Set([index]);
            },
            (axes) => this.commitAxesListChange('Reorder axes', axes)
        );
    }
    // ── Axes individual field commits ────────────────────────────────────────
    private commitAxisFieldChanges(
        axisIndex: number,
        options: {
            label: string;
            changes: Array<{
                op?: 'set' | 'remove';
                path: (string | number)[];
                oldValue: unknown;
                newValue: unknown;
            }>;
            applyAxis: (liveAxis: any) => void;
            markDirtyKey: string;
            refresh?: () => void;
        }
    ) {
        this.commitMultipleFontPathChanges({
            label: options.label,
            changes: options.changes,
            applyLocal: () => {
                const liveAxis = (window.currentFontModel ?? undefined)?.axes?.[
                    axisIndex
                ] as any;
                if (liveAxis) options.applyAxis(liveAxis);
            },
            markDirtyKey: options.markDirtyKey,
            refresh: options.refresh
        });
    }
    private commitAxisSingleField(
        axisIndex: number,
        field: 'name' | 'hidden',
        options: {
            label: string;
            oldValue: unknown;
            newValue: unknown;
            markDirtyKey: string;
            refresh?: () => void;
        }
    ) {
        this.commitAxisFieldChanges(axisIndex, {
            label: options.label,
            changes: [
                {
                    path: ['axes', axisIndex, field],
                    oldValue: options.oldValue,
                    newValue: options.newValue
                }
            ],
            applyAxis: (liveAxis) => {
                liveAxis[field] = options.newValue;
            },
            markDirtyKey: options.markDirtyKey,
            refresh: options.refresh
        });
    }
    private commitAxisNameFieldValue(
        axisIndex: number,
        nextValue: Babelfont.I18NDictionary
    ) {
        const font = window.currentFontModel ?? undefined;
        const axis = font?.axes?.[axisIndex];
        if (!axis) return;
        const previousValue = normalizeLocalizedStringValue(axis.name);
        const normalizedNextValue = normalizeLocalizedStringValue(nextValue);
        if (areLocalizedStringValuesEqual(previousValue, normalizedNextValue)) {
            this.schedulePendingTabRefresh('axes', () =>
                this.refreshVisibleTab('axes')
            );
            return;
        }
        this.commitAxisSingleField(axisIndex, 'name', {
            label: 'Edit axis name',
            oldValue: previousValue,
            newValue: normalizedNextValue,
            markDirtyKey: 'font-info-axis-name',
            refresh: () => this.refreshAxisSidebarItemSummary(axisIndex)
        });
    }
    private async commitAxisTagFieldValue(
        axisIndex: number,
        nextValue: string
    ) {
        const previousValue = this.getRecord('axis', axisIndex)?.tag;
        const hydration = this.hydrateLocalSparseFontIfNeeded();
        if (hydration && !(await hydration)) return;
        const font = window.currentFontModel ?? undefined;
        const axis = font?.axes?.[axisIndex];
        if (!axis || axis.tag !== previousValue) return;
        if (previousValue === nextValue) return;
        if (!this.assertAxisTopologyAllowed()) {
            this.forceRefreshVisibleAxesContent();
            return;
        }
        const changes: Array<{
            op?: 'set' | 'remove';
            path: (string | number)[];
            oldValue: unknown;
            newValue: unknown;
        }> = [
            {
                path: ['axes', axisIndex, 'tag'],
                oldValue: previousValue,
                newValue: nextValue
            }
        ];
        const locationMutations: Array<() => void> = [];
        this.collectAxisLocationRewrites(
            font,
            (oldLoc) => {
                if (!(previousValue in oldLoc)) return null;
                const nextLoc: Record<string, number> = {};
                for (const [k, v] of Object.entries(oldLoc))
                    nextLoc[k === previousValue ? nextValue : k] = v;
                return nextLoc;
            },
            changes,
            locationMutations
        );
        this.commitAxisFieldChanges(axisIndex, {
            label: 'Edit axis tag',
            changes,
            applyAxis: (liveAxis) => {
                liveAxis.tag = nextValue;
                for (const mutate of locationMutations) mutate();
            },
            markDirtyKey: 'font-info-axis-tag',
            refresh: () =>
                this.refreshAxesTabAndCanvas({
                    axisIndex,
                    refreshAxes: false,
                    refreshStations: true
                })
        });
    }
    private commitAxisRangeValue(
        axisIndex: number,
        field: 'min' | 'max' | 'default',
        nextValue: number
    ) {
        const font = window.currentFontModel ?? undefined;
        const axis = font?.axes?.[axisIndex];
        if (!axis) return;
        const previousValue = axis[field];
        if (previousValue === nextValue) return;
        const changes: Array<{
            op?: 'set' | 'remove';
            path: (string | number)[];
            oldValue: unknown;
            newValue: unknown;
        }> = [
            {
                path: ['axes', axisIndex, field],
                oldValue: previousValue,
                newValue: nextValue
            }
        ];
        // Keep map endpoints aligned with userspace min/max when the range moves.
        if (
            (field === 'min' || field === 'max') &&
            typeof previousValue === 'number' &&
            Array.isArray(axis.map) &&
            axis.map.length > 0
        ) {
            const previousMap = (axis.map ?? []) as [number, number][];
            let replaced = false;
            const nextMap = previousMap
                .map(([userspace, designspace]) => {
                    if (userspace === previousValue) {
                        replaced = true;
                        return [nextValue, designspace] as [number, number];
                    }
                    return [userspace, designspace] as [number, number];
                })
                .sort((left, right) => left[0] - right[0]);
            if (replaced) {
                changes.push({
                    path: ['axes', axisIndex, 'map'],
                    oldValue: previousMap,
                    newValue: nextMap
                });
            }
        }
        this.commitAxisFieldChanges(axisIndex, {
            label: `Edit axis ${field}`,
            changes,
            applyAxis: (liveAxis) => {
                liveAxis[field] = nextValue;
                const mapChange = changes.find(
                    (change) =>
                        Array.isArray(change.path) && change.path[2] === 'map'
                );
                if (mapChange) liveAxis.map = mapChange.newValue;
            },
            markDirtyKey: `font-info-axis-${field}`,
            refresh: () => this.refreshAxesTabAndCanvas({ axisIndex })
        });
    }
    private commitAxisHiddenValue(axisIndex: number, nextValue: boolean) {
        const font = window.currentFontModel ?? undefined;
        const axis = font?.axes?.[axisIndex];
        if (!axis) return;
        const previousValue = Boolean(axis.hidden);
        if (previousValue === nextValue) return;
        this.commitAxisSingleField(axisIndex, 'hidden', {
            label: 'Edit axis hidden',
            oldValue: previousValue,
            newValue: nextValue,
            markDirtyKey: 'font-info-axis-hidden'
        });
    }
    private getAxisDesignspaceValue(
        axis: Babelfont.Axis,
        userspaceValue: number | undefined
    ): number | undefined {
        if (userspaceValue === undefined || !axis.map || axis.map.length === 0)
            return undefined;
        const entry = axis.map.find(([u]) => u === userspaceValue);
        return entry?.[1] as number | undefined;
    }
    private commitAxisDesignspaceMapValue(
        axisIndex: number,
        field: 'min' | 'max' | 'default',
        nextDesignspaceValue: number | undefined
    ) {
        const font = window.currentFontModel ?? undefined;
        const axis = font?.axes?.[axisIndex];
        if (!axis) return;
        const userspaceValue = axis[field] as number | undefined;
        if (userspaceValue === undefined) return;
        const currentMap = (axis.map ?? []) as [number, number][];
        const previousDesignspaceValue = currentMap.find(
            ([u]) => u === userspaceValue
        )?.[1];
        if (previousDesignspaceValue === nextDesignspaceValue) return;
        let nextMap: [number, number][];
        if (nextDesignspaceValue === undefined)
            nextMap = currentMap.filter(([u]) => u !== userspaceValue);
        else {
            nextMap = [
                ...currentMap.filter(([u]) => u !== userspaceValue),
                [userspaceValue, nextDesignspaceValue] as [number, number]
            ].sort((a, b) => a[0] - b[0]);
        }
        this.commitAxisMapValue(
            axisIndex,
            nextMap,
            `Edit axis ${field} designspace`
        );
    }
    private commitAxisMapValue(
        axisIndex: number,
        nextMap: [number, number][],
        label: string = 'Edit axis mapping'
    ) {
        const font = window.currentFontModel ?? undefined;
        const axis = font?.axes?.[axisIndex];
        if (!axis) return;
        const previousMap = axis.map ?? null;
        const sortedMap = [...nextMap]
            .map(
                ([userspace, designspace]) =>
                    [Number(userspace), Number(designspace)] as [number, number]
            )
            .sort((a, b) => a[0] - b[0]);
        const newMap = sortedMap.length > 0 ? sortedMap : null;
        const axisMapsEqual = (
            a: [number, number][] | null | undefined,
            b: [number, number][] | null | undefined
        ): boolean => {
            if (a === b) return true;
            if (!a || !b || a.length !== b.length) return false;
            for (let i = 0; i < a.length; i += 1) {
                if (a[i]?.[0] !== b[i]?.[0] || a[i]?.[1] !== b[i]?.[1]) {
                    return false;
                }
            }
            return true;
        };
        if (axisMapsEqual(previousMap, newMap)) return;
        const changes: Array<{
            op?: 'set' | 'remove';
            path: (string | number)[];
            oldValue: unknown;
            newValue: unknown;
        }> = [
            {
                path: ['axes', axisIndex, 'map'],
                oldValue: previousMap,
                newValue: newMap
            }
        ];
        let nextMin = axis.min as number | undefined;
        let nextMax = axis.max as number | undefined;
        if (newMap && newMap.length > 0) {
            const userspaceValues = newMap.map(([userspace]) => userspace);
            const mapMin = Math.min(...userspaceValues);
            const mapMax = Math.max(...userspaceValues);
            if (typeof nextMin !== 'number' || mapMin < nextMin) {
                changes.push({
                    path: ['axes', axisIndex, 'min'],
                    oldValue: axis.min,
                    newValue: mapMin
                });
                nextMin = mapMin;
            }
            if (typeof nextMax !== 'number' || mapMax > nextMax) {
                changes.push({
                    path: ['axes', axisIndex, 'max'],
                    oldValue: axis.max,
                    newValue: mapMax
                });
                nextMax = mapMax;
            }
        }
        this.commitAxisFieldChanges(axisIndex, {
            label,
            changes,
            applyAxis: (liveAxis) => {
                liveAxis.map = newMap;
                if (typeof nextMin === 'number') liveAxis.min = nextMin;
                if (typeof nextMax === 'number') liveAxis.max = nextMax;
            },
            markDirtyKey: 'font-info-axis-map',
            refresh: () => this.refreshAxesTabAndCanvas({ axisIndex })
        });
    }
    private applyLocalRootFontFieldValue(
        key: FontRootFieldKey,
        nextValue: Babelfont.Font[FontRootFieldKey] | undefined
    ) {
        const font = window.currentFontModel;
        if (!font) return;
        if (nextValue === undefined && key === 'note') {
            font.note = undefined;
            return;
        }
        if (nextValue !== undefined)
            (font[key] as Babelfont.Font[FontRootFieldKey]) = nextValue;
    }
    private commitRootFontFieldValue(
        key: FontRootFieldKey,
        nextValue: Babelfont.Font[FontRootFieldKey] | undefined
    ) {
        const font = window.currentFontModel;
        if (!font) return;
        const previousValue = font[key];
        const isEqual =
            key === 'version'
                ? Array.isArray(previousValue) &&
                  Array.isArray(nextValue) &&
                  previousValue[0] === nextValue[0] &&
                  previousValue[1] === nextValue[1]
                : key === 'date'
                  ? previousValue instanceof Date &&
                    nextValue instanceof Date &&
                    previousValue.getTime() === nextValue.getTime()
                  : previousValue === nextValue;
        if (isEqual) {
            this.schedulePendingTabRefresh('general', () =>
                this.refreshVisibleTab('general')
            );
            return;
        }
        const normalizedOldValue =
            key === 'version'
                ? cloneVersionValue(previousValue as [number, number])
                : previousValue instanceof Date
                  ? new Date(previousValue)
                  : previousValue;
        const normalizedNextValue =
            key === 'version'
                ? cloneVersionValue(nextValue as [number, number])
                : nextValue instanceof Date
                  ? new Date(nextValue)
                  : nextValue;
        this.commitFontPathChange({
            label: 'Edit font property',
            path: [key],
            remove: nextValue === undefined,
            oldValue: normalizedOldValue,
            newValue: normalizedNextValue,
            applyLocal: () => this.applyLocalRootFontFieldValue(key, nextValue),
            markDirtyKey: 'font-info-root',
            refresh: () =>
                this.schedulePendingTabRefresh('general', () =>
                    this.refreshVisibleTab('general')
                )
        });
    }
    private applyLocalCustomOTValue(key: CustomOTFieldKey, nextValue: unknown) {
        const font = window.currentFontModel ?? undefined;
        if (!font) return;
        if (nextValue === undefined) {
            const customOTValues = font.custom_ot_values as
                Partial<Babelfont.CustomOTValues> | undefined;
            if (customOTValues) {
                delete customOTValues[key];
                if (Object.keys(customOTValues).length === 0)
                    font.custom_ot_values = undefined;
            }
            return;
        }
        if (!font.custom_ot_values)
            font.custom_ot_values = {} as Babelfont.CustomOTValues;
        const customOTValues =
            font.custom_ot_values as Partial<Babelfont.CustomOTValues>;
        customOTValues[key] = nextValue as never;
    }
    private commitCustomOTValue(key: CustomOTFieldKey, nextValue: unknown) {
        const font = window.currentFontModel ?? undefined;
        if (!font) return;
        const previousValue = (
            font.custom_ot_values as
                Partial<Babelfont.CustomOTValues> | undefined
        )?.[key];
        if (areCustomOTFieldValuesEqual(previousValue, nextValue)) {
            this.schedulePendingTabRefresh('custom_ot_values', () =>
                this.refreshVisibleTab('custom_ot_values')
            );
            return;
        }
        this.commitFontPathChange({
            label: 'Edit custom OpenType value',
            path: ['custom_ot_values', key],
            remove: nextValue === undefined,
            oldValue: cloneCustomOTFieldValue(previousValue),
            newValue: cloneCustomOTFieldValue(nextValue),
            applyLocal: () => this.applyLocalCustomOTValue(key, nextValue),
            markDirtyKey: 'font-info-custom-ot',
            stampOperations: true,
            refresh: () =>
                this.schedulePendingTabRefresh('custom_ot_values', () =>
                    this.refreshVisibleTab('custom_ot_values')
                )
        });
    }
    private refreshVisibleFeatureContent() {
        if (this.currentTab !== 'features' || !window.currentFontModel) return;
        if (
            this.featuresEditor?.isFocused?.() &&
            this._featureCodeEdit.kind === 'dirty-debouncing'
        )
            return;
        this.ensureFeaturesEditorInitialized();
        const previousSelection =
            this._featureCodeEdit.kind === 'unselected'
                ? null
                : { ...this._featureCodeEdit.item };
        const previousCursor =
            this.featuresEditor?.getCursorPosition?.() ?? null;
        const previousScrollTop =
            this.featuresEditor?.session?.getScrollTop?.() ?? null;
        const previousScrollLeft =
            this.featuresEditor?.session?.getScrollLeft?.() ?? null;
        this.loadAllLists();
        this.markTabFresh('features');
        if (this.pendingGeneratedFeatureReveal) {
            this.pendingGeneratedFeatureReveal = false;
            if (this.pluginSettingsOpenId) this.revealGeneratedFeature();
        }
        if (
            previousSelection &&
            this._featureCodeEdit.kind !== 'unselected' &&
            previousSelection.type === this._featureCodeEdit.item.type &&
            previousSelection.key === this._featureCodeEdit.item.key
        ) {
            if (previousCursor) {
                this.featuresEditor?.moveCursorTo?.(
                    previousCursor.row,
                    previousCursor.column
                );
            }
            if (previousScrollTop !== null)
                this.featuresEditor?.session?.setScrollTop?.(previousScrollTop);
            if (previousScrollLeft !== null) {
                this.featuresEditor?.session?.setScrollLeft?.(
                    previousScrollLeft
                );
            }
        }
    }
    private syncManageFeaturesCheckbox() {
        const box = this.featuresTab?.querySelector(
            '#feature-manage-checkbox'
        ) as HTMLInputElement | null;
        if (box) {
            box.checked =
                !!window.currentFontModel?.counterpunchManagesFeatures;
        }
    }
    private async onManageFeaturesChanged(box: HTMLInputElement) {
        const font = window.currentFontModel;
        if (!font) return;
        if (!box.checked) {
            try {
                runBridgeTransaction(
                    window.patchSyncEngine,
                    'Stop managing automatic features',
                    null,
                    {
                        compileChangeSource: 'feature-code',
                        compileEditType: null
                    },
                    () => {
                        font.setCounterpunchManagesFeatures(false);
                    }
                );
            } catch (error) {
                reportRefusedEdit(error);
            }
        } else {
            if (this.manageFeaturesModalOpen) {
                this.syncManageFeaturesCheckbox();
                return;
            }
            this.manageFeaturesModalOpen = true;
            try {
                const confirmed = await confirmAutomaticFeaturesTakeover();
                if (window.currentFontModel !== font) return;
                if (confirmed) {
                    try {
                        if (
                            enableAutomaticFeatures('Manage automatic features')
                        ) {
                            window.dispatchEvent(
                                new CustomEvent('generatedFeaturesChanged')
                            );
                        }
                    } catch (error) {
                        reportRefusedEdit(error);
                    }
                }
            } finally {
                this.manageFeaturesModalOpen = false;
            }
        }
        if (window.currentFontModel !== font) return;
        this.syncManageFeaturesCheckbox();
        this.loadAllLists();
    }
    private loadAllLists() {
        console.log('[FontInfo] loadAllLists called');
        this.syncManageFeaturesCheckbox();
        this.loadPrefixesList();
        this.loadClassesList();
        this.loadFeaturesList();
    }
    private loadKeyedFeatureList(options: {
        containerId: string;
        type: 'prefix' | 'class';
        emptyText: string;
        entries: Record<string, any> | undefined;
        listItems: Map<string, HTMLElement>;
        codeData: Map<string, string>;
        beforePopulate?: () => void;
        onItem?: (key: string, code: string) => void;
    }): void {
        const listContainer = document.getElementById(options.containerId);
        if (!listContainer) return;
        const previousKeys = [...options.listItems.keys()];
        const entries = options.entries;
        const keys = entries ? Object.keys(entries) : [];
        if (!entries || keys.length === 0) {
            listContainer.innerHTML = `<div class="features-empty">${options.emptyText}</div>`;
            options.listItems.clear();
            this.settleRemovedKeyedSelection(options.type, previousKeys, []);
            return;
        }
        options.listItems.clear();
        options.codeData.clear();
        options.beforePopulate?.();
        listContainer.innerHTML = '';
        keys.forEach((key) => {
            const entry = entries[key];
            const code = entry.code || '';
            const item = this.createListItem(options.type, key, entry);
            options.listItems.set(key, item);
            options.codeData.set(key, code);
            options.onItem?.(key, code);
            listContainer.appendChild(item);
        });
        if (this.searchTerms.length > 0) this.applyFeaturesSearch();
        this.settleRemovedKeyedSelection(options.type, previousKeys, keys);
    }
    private loadPrefixesList() {
        this.loadKeyedFeatureList({
            containerId: 'prefixes-list',
            type: 'prefix',
            emptyText: 'No prefixes',
            entries: window.currentFontModel?.features?.prefixes,
            listItems: this.prefixListItems,
            codeData: this.prefixCodeData
        });
    }
    private parseClassGlyphMembers(classCode: string): Set<string> {
        return parseFeatureClassGlyphMembers(classCode);
    }
    private getAllGlyphsInClass(
        className: string,
        visited: Set<string> = new Set()
    ): Set<string> {
        return resolveFeatureClassGlyphs(
            className,
            this.classGlyphMembers,
            visited
        );
    }
    private loadClassesList() {
        this.loadKeyedFeatureList({
            containerId: 'classes-list',
            type: 'class',
            emptyText: 'No classes',
            entries: window.currentFontModel?.features?.classes,
            listItems: this.classListItems,
            codeData: this.classCodeData,
            beforePopulate: () => this.classGlyphMembers.clear(),
            onItem: (key, code) => {
                this.classGlyphMembers.set(
                    key,
                    this.parseClassGlyphMembers(code)
                );
            }
        });
    }
    private extractLanguageSystems(): string[] {
        return extractFontLanguageSystems(window.currentFontModel?.features);
    }
    private loadPluginSettingsList(): void {
        const list = document.getElementById('plugin-settings-list');
        if (!list) return;
        list.replaceChildren();
        const plugins = [
            ...pluginSettingsRegistry.pluginsForTarget('font-info.features'),
            ...pluginSettingsRegistry.pluginsForTarget('font-info.skills')
        ];
        const heading = document.getElementById('plugin-settings-heading');
        const visible = plugins.length > 0;
        list.hidden = !visible;
        if (heading) heading.hidden = !visible;
        if (!visible) {
            if (this.pluginSettingsOpenId) this.closePluginSettingsForm();
            return;
        }
        for (const plugin of plugins) {
            const item = createEl('div', 'feature-list-item sidebar-item');
            item.dataset.pluginId = plugin.pluginId;
            item.appendChild(createEl('span', 'feature-name', plugin.title));
            item.addEventListener('click', () =>
                this.showPluginSettings(plugin.pluginId)
            );
            list.appendChild(item);
        }
    }
    private closePluginSettingsForm(): void {
        const form = document.getElementById('plugin-settings-form');
        const editor = document.getElementById('features-editor');
        const legend = document.querySelector(
            '#fontinfo-features-content .glyph-filter-legend'
        ) as HTMLElement | null;
        if (form) form.classList.remove('is-open');
        document
            .querySelectorAll(
                '#plugin-settings-list .feature-list-item.selected'
            )
            .forEach((item) => item.classList.remove('selected'));
        if (editor) editor.style.display = '';
        if (legend) legend.style.display = '';
        this.pluginSettingsOpenId = null;
    }
    private revealGeneratedFeature(): void {
        const features = window.currentFontModel?.features?.features || [];
        const selectedIndex =
            this._featureCodeEdit.kind !== 'unselected' &&
            this._featureCodeEdit.item.type === 'feature' &&
            typeof this._featureCodeEdit.item.key === 'number'
                ? this._featureCodeEdit.item.key
                : -1;
        const generatedIndex = features.findIndex(([, code]) => {
            const stamp = (
                code?.format_specific as
                    { 'com.counterpunch.generator'?: unknown } | undefined
            )?.['com.counterpunch.generator'];
            return !!stamp && code?.automatic !== false;
        });
        const index = selectedIndex >= 0 ? selectedIndex : generatedIndex;
        this.closePluginSettingsForm();
        if (index >= 0) this.selectItem('feature', index);
    }
    private showPluginSettings(pluginId: string): void {
        const editor = document.getElementById('features-editor');
        const form = document.getElementById('plugin-settings-form');
        const legend = document.querySelector(
            '#fontinfo-features-content .glyph-filter-legend'
        ) as HTMLElement | null;
        if (editor) editor.style.display = 'none';
        if (legend) legend.style.display = 'none';
        if (!form) return;
        this.pluginSettingsOpenId = pluginId;
        form.classList.add('is-open');
        document
            .querySelectorAll('#plugin-settings-list .feature-list-item')
            .forEach((item) => {
                item.classList.toggle(
                    'selected',
                    (item as HTMLElement).dataset.pluginId === pluginId
                );
            });
        document
            .querySelectorAll(
                '#prefixes-list .feature-list-item.selected, #classes-list .feature-list-item.selected, #features-list .feature-list-item.selected'
            )
            .forEach((item) => item.classList.remove('selected'));
        pluginSettingsRegistry.render(form, pluginId, () =>
            this.showPluginSettings(pluginId)
        );
    }
    private loadFeaturesList(options?: {
        preserveFeatureEditorDraft?: boolean;
    }) {
        this.loadPluginSettingsList();
        const listContainer = document.getElementById('features-list');
        console.log(
            '[FontInfo] loadFeaturesList - container found:',
            Boolean(listContainer)
        );
        if (!listContainer) return;
        this.featureDragController.clearDropIndicator();
        const font = window.currentFontModel;
        const features = font?.features?.features || [];
        console.log('[FontInfo] Found', features.length, 'features');
        if (!font?.features || features.length === 0) {
            listContainer.innerHTML =
                '<div class="features-empty">No features</div>';
            this.featureListItems.clear();
            this.settleFeatureEditorSelection([], options);
            return;
        }
        // Detect supported scripts and create dropdown
        const supportedScripts = this.extractLanguageSystems();
        console.log('[FontInfo] Supported scripts:', supportedScripts);
        // Map scripts to shapers and deduplicate
        const shaperMap = groupScriptsByShaper(supportedScripts);
        // Get unique shapers sorted alphabetically
        const availableShapers = Array.from(shaperMap.keys());
        // Ensure selectedShaper is valid, otherwise use first available
        if (
            !availableShapers.includes(this.selectedShaper) &&
            availableShapers.length > 0
        ) {
            this.selectedShaper = availableShapers[0];
            console.log(
                '[FontInfo] Defaulting to shaper:',
                this.selectedShaper
            );
        }
        // Build feature list with shaper dropdown
        // Save scroll position before rebuilding
        const sidebar = listContainer.closest('.features-sidebar');
        const wasAtBottom = sidebar
            ? sidebar.scrollHeight - sidebar.scrollTop - sidebar.clientHeight <
              5
            : false;
        this.featureListItems.clear();
        this.featureCodeData.clear();
        listContainer.innerHTML = '';
        // Add shaper selector dropdown if multiple shapers
        if (availableShapers.length > 1) {
            const scriptSelectorContainer = createEl(
                'div',
                'feature-script-selector'
            );
            const label = createEl(
                'span',
                'feature-script-selector-label',
                'Shaper'
            );
            const select = createEl('select', 'feature-script-dropdown');
            availableShapers.forEach((shaper) => {
                const option = createEl(
                    'option',
                    undefined,
                    shaper.charAt(0).toUpperCase() + shaper.slice(1)
                );
                option.value = shaper;
                if (shaper === this.selectedShaper) option.selected = true;
                select.appendChild(option);
            });
            select.addEventListener('change', () => {
                this.selectedShaper = select.value;
                console.log(
                    '[FontInfo] Shaper changed to:',
                    this.selectedShaper
                );
                this.loadFeaturesList(); // Reload with new shaper order
            });
            scriptSelectorContainer.append(label, select);
            listContainer.appendChild(scriptSelectorContainer);
        }
        // Get feature execution order for selected shaper
        const executionOrder = getFeatureExecutionOrder(this.selectedShaper);
        console.log(
            '[FontInfo] Execution order for',
            this.selectedShaper,
            ':',
            executionOrder
        );
        // Build categorized feature lists
        const categorized = categorizeFeaturesForShaper(
            features,
            executionOrder
        );
        // Helper to add section header
        const addSectionHeader = (text: string) => {
            listContainer.appendChild(
                createEl('div', 'feature-section-separator', text)
            );
        };
        // Add features by category
        const shaperDisplayName =
            this.selectedShaper.charAt(0).toUpperCase() +
            this.selectedShaper.slice(1);
        const featureSections = [
            {
                items: categorized.usedByShaper,
                header: `Used by ${shaperDisplayName} shaper`,
                dimmed: false
            },
            {
                items: categorized.discretionary,
                header: 'Discretionary (sortable)',
                dimmed: false
            },
            {
                items: categorized.postUserFeatures,
                header: `Used by ${shaperDisplayName} shaper, continued`,
                dimmed: false
            },
            {
                items: categorized.notUsedByShaper,
                header: `Inactive for ${shaperDisplayName} shaper`,
                dimmed: true
            }
        ];
        for (const section of featureSections) {
            if (section.items.length === 0) continue;
            addSectionHeader(section.header);
            for (const {
                tag,
                codeData,
                index,
                isDiscretionary: isDisc,
                isUserFeature
            } of section.items) {
                const item = this.createListItem(
                    'feature',
                    index,
                    codeData,
                    tag,
                    isDisc,
                    isUserFeature
                );
                if (section.dimmed) item.style.opacity = '0.6';
                this.featureListItems.set(index, item);
                this.featureCodeData.set(index, {
                    tag,
                    code: codeData.code || ''
                });
                listContainer.appendChild(item);
            }
        }
        // Apply search filter if there are active search terms
        if (this.searchTerms.length > 0) this.applyFeaturesSearch();
        // Keep a focused dirty editor draft intact while its sidebar is rebuilt
        // for an external model sync. The selected feature may have a new index.
        // A feature that disappeared is replaced by a neighbor, or the editor
        // is cleared when the list is empty.
        this.settleFeatureEditorSelection(features, options);
        // Restore scroll position if was at bottom
        if (wasAtBottom && sidebar) sidebar.scrollTop = sidebar.scrollHeight;
    }
    private settleFeatureEditorSelection(
        features: Array<[string, Babelfont.PossiblyAutomaticCode]>,
        options?: { preserveFeatureEditorDraft?: boolean }
    ): void {
        if (
            this._featureCodeEdit.kind === 'unselected' ||
            this._featureCodeEdit.item.type !== 'feature'
        ) {
            if (
                !options?.preserveFeatureEditorDraft &&
                this._featureCodeEdit.kind === 'unselected' &&
                features.length > 0
            )
                this.selectItem('feature', 0);
            return;
        }
        const currentTag = this._featureCodeEdit.featureTag;
        // A font can have a feature twice, so the same place comes first.
        const currentIndex = Number(this._featureCodeEdit.item.key);
        const matchingFeatureIndex = !currentTag
            ? -1
            : features[currentIndex]?.[0] === currentTag
              ? currentIndex
              : features.findIndex(([tag]) => tag === currentTag);
        if (matchingFeatureIndex >= 0) {
            if (options?.preserveFeatureEditorDraft) {
                const nextItem: SelectedItem = {
                    type: 'feature',
                    key: matchingFeatureIndex
                };
                if (this._featureCodeEdit.kind === 'dirty-debouncing') {
                    this.transitionFeatureCodeEdit({
                        kind: 'dirty-debouncing',
                        item: nextItem,
                        featureTag: currentTag,
                        timer: this._featureCodeEdit.timer
                    });
                } else {
                    this.transitionFeatureCodeEdit({
                        kind: 'clean',
                        item: nextItem,
                        featureTag: currentTag
                    });
                }
                this.featureListItems
                    .get(matchingFeatureIndex)
                    ?.classList.add('selected');
                this.notifyHistoryScopeChange();
                return;
            }
            this.selectItem('feature', matchingFeatureIndex);
            return;
        }
        if (features.length === 0) {
            this.clearEditor();
            return;
        }
        const previousIndex =
            typeof this._featureCodeEdit.item.key === 'number'
                ? this._featureCodeEdit.item.key
                : 0;
        const nextIndex = Math.min(
            Math.max(previousIndex, 0),
            features.length - 1
        );
        this.selectItem('feature', nextIndex);
    }
    private settleRemovedKeyedSelection(
        type: 'prefix' | 'class',
        previousKeys: string[],
        nextKeys: string[]
    ): void {
        if (
            this._featureCodeEdit.kind === 'unselected' ||
            this._featureCodeEdit.item.type !== type
        )
            return;
        const key = String(this._featureCodeEdit.item.key);
        if (nextKeys.includes(key)) {
            const items =
                type === 'prefix' ? this.prefixListItems : this.classListItems;
            items.get(key)?.classList.add('selected');
            return;
        }
        if (nextKeys.length === 0) {
            this.clearEditor();
            return;
        }
        const previousIndex = previousKeys.indexOf(key);
        const nextIndex = Math.min(
            previousIndex < 0 ? 0 : previousIndex,
            nextKeys.length - 1
        );
        this.selectItem(type, nextKeys[nextIndex]);
    }
    private selectedGeneratorStamp() {
        const font = window.currentFontModel;
        const selected =
            this._featureCodeEdit.kind === 'unselected'
                ? null
                : this._featureCodeEdit.item;
        if (!font?.features || selected?.type !== 'feature') return null;
        if (typeof selected.key !== 'number') return null;
        const code = font.features.features?.[selected.key]?.[1];
        if (!code?.automatic) return null;
        return generatorStamp(code);
    }
    private updateFeatureSourceHeader(
        codeData?: Babelfont.PossiblyAutomaticCode
    ) {
        const summary = document.getElementById('feature-source-summary');
        const regenerate = document.getElementById('feature-regenerate-button');
        const stamp =
            codeData?.automatic === true ? generatorStamp(codeData) : null;
        const described = stamp
            ? pluginSettingsRegistry.describe(stamp.generator)
            : null;
        const visible = Boolean(stamp);
        if (summary) {
            summary.hidden = !visible;
            summary.textContent = stamp
                ? featureSourceHeaderText(stamp, described?.summary)
                : '';
        }
        if (regenerate) regenerate.hidden = !visible;
        if (this.featureSourcePopup?.state.isVisible)
            this.featureSourcePopup.setContent(this.featureSourcePopupHtml());
    }
    private featureSourcePopupHtml(): string {
        const stamp = this.selectedGeneratorStamp();
        const described = stamp
            ? pluginSettingsRegistry.describe(stamp.generator)
            : null;
        if (!stamp || !described) return '';
        const settings = described.settings
            .map(
                (setting) => `
                <section class="feature-source-setting">
                    <div class="feature-source-setting-label">${escapeFeatureHtml(setting.label)}</div>
                    <div class="feature-source-setting-value">${escapeFeatureHtml(setting.value)}</div>
                    ${
                        setting.help
                            ? `<p class="feature-source-setting-help">${escapeFeatureHtml(setting.help)}</p>`
                            : ''
                    }
                </section>`
            )
            .join('');
        return `
            <div class="feature-source-popup">
                <div class="feature-source-popup-title">${escapeFeatureHtml(described.title)}</div>
                <div class="feature-source-popup-id">${escapeFeatureHtml([described.pluginId, stamp.capability, described.version].filter(Boolean).join(' · '))}</div>
                ${settings}
            </div>`;
    }
    private initFeatureSourcePopup() {
        const summary = document.getElementById('feature-source-summary');
        if (!summary || this.featureSourcePopup) return;
        const tippyResult = tippy(summary, {
            content: '',
            allowHTML: true,
            interactive: true,
            trigger: 'click',
            theme: getTheme(),
            placement: 'bottom-start',
            arrow: false,
            offset: [0, 6],
            maxWidth: 360,
            appendTo: document.body,
            zIndex: 9999,
            onShow: (instance) => {
                const html = this.featureSourcePopupHtml();
                if (!html) return false;
                instance.setContent(html);
            }
        });
        this.featureSourcePopup = Array.isArray(tippyResult)
            ? (tippyResult[0] ?? null)
            : tippyResult;
    }
    private initFeatureContextMenu() {
        const sidebar = this.featuresTab?.querySelector(
            '.features-sidebar'
        ) as HTMLElement | null;
        if (!sidebar || this.featureContextMenu) return;
        this.featureContextMenu = createBackdropTippyMenu(sidebar, {
            backdropClass: 'feature-context-menu-backdrop',
            backdropTargetElement: sidebar,
            getReferenceClientRect: null as unknown as () => DOMRect,
            onShown: (instance) => {
                const menu = instance.popper.querySelector('.plugin-menu');
                if (!menu) return;
                setupMenuKeyboardNav(menu);
                if (
                    (menu as HTMLElement & { _handlersSetup?: boolean })
                        ._handlersSetup
                )
                    return;
                (
                    menu as HTMLElement & { _handlersSetup?: boolean }
                )._handlersSetup = true;
                menu.addEventListener('click', (event) => {
                    const action = (event.target as HTMLElement | null)
                        ?.closest('.plugin-menu-item')
                        ?.getAttribute('data-action');
                    const target = this.featureContextTarget;
                    if (!action || !target) return;
                    instance.hide();
                    this.runFeatureContextAction(
                        action,
                        target.type,
                        target.key
                    );
                });
            }
        });
        sidebar.addEventListener('contextmenu', (event) => {
            const row = (event.target as HTMLElement | null)?.closest(
                '.feature-list-item[data-item-type]'
            ) as HTMLElement | null;
            if (!row || !this.featureContextMenu) return;
            const type = row.dataset.itemType as FeatureItemType;
            const key =
                type === 'feature'
                    ? Number(row.dataset.itemKey)
                    : String(row.dataset.itemKey);
            const html = this.featureContextMenuHtml(type, key);
            if (!html) return;
            event.preventDefault();
            event.stopPropagation();
            this.featureContextTarget = { type, key };
            this.featureContextMenu.setContent(html);
            this.featureContextMenu.setProps({
                getReferenceClientRect: () =>
                    ({
                        width: 0,
                        height: 0,
                        top: event.clientY,
                        bottom: event.clientY,
                        left: event.clientX,
                        right: event.clientX,
                        x: event.clientX,
                        y: event.clientY,
                        toJSON: () => ({})
                    }) as DOMRect
            });
            this.featureContextMenu.show();
        });
    }
    private featureContextMenuHtml(
        type: FeatureItemType,
        key: string | number
    ): string {
        const codeData = this.codeDataFor(type, key);
        if (!codeData) return '';
        const row = (action: string, icon: string, label: string) => `
            <div class="plugin-menu-item" data-action="${action}" role="menuitem">
                <span class="material-symbols-outlined">${icon}</span>
                <span>${label}</span>
            </div>`;
        const rows = [
            row('rename', 'edit', 'Rename…'),
            row('duplicate', 'content_copy', 'Duplicate'),
            row('delete', 'delete', 'Delete…')
        ];
        const stamp = generatorStamp(codeData);
        if (stamp && codeData.automatic)
            rows.push(row('regenerate', 'refresh', 'Regenerate'));
        if (!stamp && !codeData.automatic) {
            rows.push(
                row(
                    'mark-automatic',
                    'sync_disabled',
                    'Mark as automatic for Glyphs'
                )
            );
        }
        return `<div class="plugin-menu" tabindex="0" role="menu" aria-label="${FEATURE_ITEM_NOUN[type]}">${rows.join('')}</div>`;
    }
    private runFeatureContextAction(
        action: string,
        type: FeatureItemType,
        key: string | number
    ): void {
        if (action === 'rename') this.startRenameItem(type, key);
        else if (action === 'duplicate') this.duplicateFeatureItem(type, key);
        else if (action === 'delete') void this.deleteFeatureItem(type, key);
        else if (action === 'regenerate') {
            const stamp = generatorStamp(this.codeDataFor(type, key));
            if (stamp) void featureGeneratorEngine.regenerate(stamp.generator);
        } else if (action === 'mark-automatic') {
            this.closePluginSettingsForm();
            this.selectItem(type, key);
            this.setSelectedAutomatic(true, 'Mark as automatic for Glyphs');
        }
    }
    private createListItem(
        type: FeatureItemType,
        key: string | number,
        codeData: Babelfont.PossiblyAutomaticCode,
        tag?: string,
        isDiscretionaryFeature?: boolean,
        isUserFeature?: boolean
    ): HTMLElement {
        const item = document.createElement('div');
        item.className = 'feature-list-item sidebar-item';
        item.dataset.itemType = type;
        item.dataset.itemKey = String(key);
        // Add draggable attribute for discretionary features
        if (isDiscretionaryFeature && isUserFeature) {
            item.setAttribute('draggable', 'true');
            item.dataset.featureIndex = String(key);
            item.classList.add('draggable-feature');
            item.addEventListener('dragstart', (e) =>
                this.featureDragController.onDragStart(e, key as number)
            );
            item.addEventListener('dragover', (e) =>
                this.featureDragController.onDragOver(e, key as number)
            );
            item.addEventListener('drop', (e) =>
                this.featureDragController.onDrop(e, key as number)
            );
            item.addEventListener('dragend', () =>
                this.featureDragController.onDragEnd()
            );
        }
        // Three columns line every row up: the GSUB/GPOS dots (empty for
        // classes), the name, and the status icons.
        const lead = createEl('div', 'feature-item-lead');
        const main = createEl('div', 'feature-item-main');
        const icons = createEl('div', 'feature-item-icons');
        item.append(lead, main, icons);
        // For features and prefixes, show GSUB/GPOS indicators
        if (type === 'feature' || type === 'prefix') {
            const font = window.currentFontModel;
            const analysis =
                font && type === 'feature' && tag
                    ? font.analyzeFeatureTables(tag)
                    : font && type === 'prefix' && typeof key === 'string'
                      ? font.analyzePrefix(key)
                      : { hasGSUB: false, hasGPOS: false };
            const tableIndicator = createEl('div', 'feature-table-indicator');
            for (const [present, title] of [
                [analysis.hasGSUB, 'GSUB (Glyph Substitution)'],
                [analysis.hasGPOS, 'GPOS (Glyph Positioning)']
            ] as const) {
                const circle = createEl('div', 'feature-table-circle');
                circle.style.opacity = present ? '0.7' : '0.1';
                circle.title = present ? title : '';
                tableIndicator.appendChild(circle);
            }
            lead.appendChild(tableIndicator);
        }
        const nameSpan = createEl('span', 'feature-name');
        if (type === 'feature' && tag) {
            main.appendChild(createEl('span', 'feature-tag', tag));
            const tagCheck = validateFeatureTag(tag);
            nameSpan.textContent =
                getFeatureName(tag) ||
                (tagCheck.level === 'ok'
                    ? tagCheck.message
                    : 'Unregistered tag');
            if (tagCheck.level !== 'ok') {
                const issueIcon = createEl(
                    'span',
                    `material-symbols-outlined feature-tag-issue-icon is-${tagCheck.level}`,
                    tagCheck.level === 'error' ? 'error' : 'warning'
                );
                issueIcon.title = tagCheck.message;
                icons.appendChild(issueIcon);
            }
        } else {
            // Prefixes and classes show their key
            setBreakableName(nameSpan, String(key));
        }
        main.appendChild(nameSpan);
        // Automatic generation indicator
        if (codeData.automatic) {
            const stamp = generatorStamp(codeData);
            const described = stamp
                ? pluginSettingsRegistry.describe(stamp.generator)
                : null;
            const managed =
                !!stamp &&
                !!window.currentFontModel?.counterpunchManagesFeatures;
            const autoIcon = createEl(
                'span',
                `material-symbols-outlined feature-auto-icon${managed ? ' is-managed' : ''}`,
                managed ? 'sync' : 'sync_disabled'
            );
            autoIcon.title = managed
                ? `Generated by Counterpunch${described ? ` (${described.title})` : ''}`
                : 'Automatic in source. Counterpunch does not update it.';
            icons.appendChild(autoIcon);
            if (stamp) item.dataset.generator = stamp.generator;
        }
        if (this.isFeatureErrorTarget(type, key))
            this.addFeatureErrorIcon(item, this.featureErrorTarget!.message);
        item.addEventListener('click', () => {
            this.closePluginSettingsForm();
            this.selectItem(type, key);
        });
        item.addEventListener('dblclick', (event) => {
            if ((event.target as HTMLElement).closest('input')) return;
            event.preventDefault();
            this.startRenameItem(type, key);
        });
        return item;
    }
    private selectItem(
        type: FeatureItemType,
        key: string | number,
        scrollIntoView: boolean = false
    ) {
        const font = window.currentFontModel;
        if (!font || !font.features) return;
        let codeData: Babelfont.PossiblyAutomaticCode | undefined;
        let label = '';
        let nextFeatureTag: string | null = null;
        // Get the code data based on type
        if (type === 'prefix') {
            if (typeof key !== 'string') return;
            codeData = font.features.prefixes?.[key];
            label = `prefix: ${key}`;
        } else if (type === 'class') {
            if (typeof key !== 'string') return;
            codeData = font.features.classes?.[key];
            label = `class: ${key}`;
        } else if (type === 'feature') {
            if (typeof key !== 'number') return;
            const features = font.features.features || [];
            if (key < 0 || key >= features.length) return;
            const [tag, code] = features[key];
            codeData = code;
            label = `feature: ${tag}`;
            nextFeatureTag = tag;
        }
        if (!codeData) return;
        this.transitionFeatureCodeEdit({
            kind: 'clean',
            item: { type, key },
            featureTag: nextFeatureTag
        });
        // Update all list item states
        this.prefixListItems.forEach((item) =>
            item.classList.remove('selected')
        );
        this.classListItems.forEach((item) =>
            item.classList.remove('selected')
        );
        this.featureListItems.forEach((item) =>
            item.classList.remove('selected')
        );
        // Highlight selected item
        const selectedElement =
            type === 'prefix'
                ? this.prefixListItems.get(key as string)
                : type === 'class'
                  ? this.classListItems.get(key as string)
                  : this.featureListItems.get(key as number);
        if (selectedElement) {
            selectedElement.classList.add('selected');
            // Scroll into view if navigating with keyboard
            if (scrollIntoView) {
                selectedElement.scrollIntoView?.({
                    block: 'nearest',
                    behavior: 'smooth'
                });
            }
        }
        // Load code into editor
        if (this.featuresEditor) {
            this.setFeatureEditorValue(codeData.code || '');
            this.setFeatureEditorEditable(!codeData.automatic);
            // Enable line wrapping for all cases (prefixes, classes, and features)
            this.featuresEditor.session.setUseWrapMode(true);
            // Highlight search terms in the loaded content
            this.highlightSearchTermsInEditor();
        }
        // Update automatic checkbox
        this.setFeatureAutoCheckbox(Boolean(codeData.automatic), false);
        this.updateFeatureSourceHeader(codeData);
        this.updateAutomaticControl(codeData);
        this.updateFeatureTagIssue();
        this.refreshStructureButtons();
        this.updateFeatureErrorDisplayForSelection();
        this.notifyHistoryScopeChange();
        console.log(`[FontInfo] Selected ${label}`);
    }
    private setFeatureEditorValue(value: string): void {
        if (!this.featuresEditor) return;
        this.suppressFeatureEditorChange = true;
        try {
            this.featuresEditor.setValue(value, -1);
        } finally {
            this.suppressFeatureEditorChange = false;
        }
        this.markFeatureCodeClean();
    }
    private setFeatureAutoCheckbox(checked: boolean, disabled: boolean): void {
        const autoCheckbox = document.getElementById(
            'feature-automatic-checkbox'
        ) as HTMLInputElement | null;
        if (autoCheckbox) {
            autoCheckbox.checked = checked;
            autoCheckbox.disabled = disabled;
        }
    }
    private clearEditor() {
        this.transitionFeatureCodeEdit({ kind: 'unselected' });
        this.clearFeatureCodeCommitDebounce();
        this.clearFeatureErrorMarker();
        this.featureErrorTarget = null;
        this.notifyHistoryScopeChange();
        if (this.featuresEditor) {
            this.setFeatureEditorValue('');
            // Clear search markers when editor is cleared
            this.searchMarkers.forEach((id) =>
                this.featuresEditor.session.removeMarker(id)
            );
            this.searchMarkers = [];
        }
        this.setFeatureAutoCheckbox(false, true);
        this.updateFeatureSourceHeader();
        this.setFeatureEditorEditable(false);
        this.updateAutomaticControl();
        this.updateFeatureTagIssue();
        this.refreshStructureButtons();
    }
    /**
     * Clear any pending delayed feature-code commit.
     */
    private clearFeatureCodeCommitDebounce() {
        if (
            this._featureCodeEdit.kind !== 'dirty-debouncing' ||
            this._featureCodeEdit.timer === null
        )
            return;
        clearTimeout(this._featureCodeEdit.timer);
        this._featureCodeEdit = {
            ...this._featureCodeEdit,
            timer: null
        };
    }
    /**
     * Schedule a feature-code commit after typing settles.
     */
    private scheduleFeatureCodeCommitDebounce() {
        if (this._featureCodeEdit.kind === 'unselected') return;
        const { item, featureTag } = this._featureCodeEdit;
        const timer = window.setTimeout(() => {
            if (
                this._featureCodeEdit.kind === 'dirty-debouncing' &&
                this._featureCodeEdit.timer === timer
            ) {
                this._featureCodeEdit = {
                    ...this._featureCodeEdit,
                    timer: null
                };
            }
            this.commitFeatureCodeChanges();
        }, FEATURE_CODE_COMPILE_DEBOUNCE_MS);
        this.transitionFeatureCodeEdit({
            kind: 'dirty-debouncing',
            item,
            featureTag,
            timer
        });
    }
    private onFeatureCodeChanged() {
        if (this.suppressFeatureEditorChange) return;
        if (this._featureCodeEdit.kind === 'clean') {
            this.transitionFeatureCodeEdit({
                kind: 'dirty-debouncing',
                item: this._featureCodeEdit.item,
                featureTag: this._featureCodeEdit.featureTag,
                timer: null
            });
        }
        this.scheduleFeatureCodeCommitDebounce();
        this.clearFeatureErrorMarker();
        this.featureErrorTarget = null;
        this.featureErrorIssue = null;
        this.refreshFeatureErrorIconInSidebar();
    }
    /**
     * Synchronously flush any pending debounced feature-code edit to the font
     * model so saves triggered within the debounce window never drop edits.
     */
    flushPendingFeatureCodeCommit(): void {
        if (this._featureCodeEdit.kind !== 'dirty-debouncing') return;
        this.commitFeatureCodeChanges();
    }
    private commitFeatureCodeChanges() {
        this.clearFeatureCodeCommitDebounce();
        if (
            !this.featuresEditor ||
            this._featureCodeEdit.kind === 'unselected'
        ) {
            this.markFeatureCodeClean();
            return;
        }
        const font = window.currentFontModel;
        if (!font || !font.features) {
            this.markFeatureCodeClean();
            return;
        }
        const { type, key } = this._featureCodeEdit.item;
        const selectedTag = this._featureCodeEdit.featureTag;
        let codeData: Babelfont.PossiblyAutomaticCode | undefined;
        if (type === 'prefix' && typeof key === 'string')
            codeData = font.features.prefixes?.[key];
        else if (type === 'class' && typeof key === 'string')
            codeData = font.features.classes?.[key];
        else if (type === 'feature' && typeof key === 'number') {
            const features = font.features.features || [];
            if (
                key < features.length &&
                (selectedTag === null || features[key][0] === selectedTag)
            )
                codeData = features[key][1];
            else {
                this.markFeatureCodeClean();
                requestAnimationFrame(() =>
                    this.refreshVisibleFeatureContent()
                );
                return;
            }
        }
        if (!codeData) {
            this.markFeatureCodeClean();
            return;
        }
        const newCode = this.featuresEditor.getValue();
        const previousCode = codeData.code || '';
        const previousAutomatic = Boolean(codeData.automatic);
        const nextAutomatic = false;
        if (newCode === previousCode) {
            this.markFeatureCodeClean();
            this.schedulePendingTabRefresh(
                'features',
                () => this.refreshVisibleFeatureContent(),
                { requireCurrentTab: false }
            );
            return;
        }
        const bridge = window.patchSyncEngine;
        const path = this.getSelectedCodePath();
        const automaticPath = this.getSelectedAutomaticFlagPath();
        const historyTarget = this.getSelectedCodeHistoryTarget();
        const fontManager = window.fontManager;
        const currentFont = fontManager?.currentFont;
        // With the bridge, the code is set inside the commit's transaction:
        // the model write and the change set below then make one update and
        // one history step, not two.
        const applyCode = () => {
            codeData.code = newCode;
            if (previousAutomatic) codeData.automatic = nextAutomatic;
        };
        if (!bridge || !path) applyCode();
        this.markFeatureCodeClean();
        if (previousAutomatic)
            this.syncAutomaticFeatureControls(codeData, nextAutomatic);
        if (fontManager && currentFont)
            fontManager.setEditingCompileContext('feature-code', null);
        if (!bridge || !path) {
            if (currentFont) currentFont.markDirty('feature-code');
            if (fontManager?.isReady()) {
                void fontCompilation
                    .awaitWorkerDocumentSync()
                    .then(() => {
                        window.autoCompileManager?.checkAndSchedule?.();
                    })
                    .catch((error: any) => {
                        console.error(
                            'Failed to compile font after feature code change:',
                            error
                        );
                    });
            }
            return;
        }
        const operations: Array<{
            op: 'set';
            path: (string | number)[];
            oldValue: unknown;
            newValue: unknown;
        }> = [
            {
                op: 'set',
                path,
                oldValue: previousCode,
                newValue: newCode
            }
        ];
        if (previousAutomatic && automaticPath) {
            operations.push({
                op: 'set',
                path: automaticPath,
                oldValue: previousAutomatic,
                newValue: nextAutomatic
            });
        }
        let appliedCode = false;
        try {
            this.runFeatureCodeTransaction(
                bridge,
                'Edit feature code',
                historyTarget,
                operations,
                () => {
                    applyCode();
                    appliedCode = true;
                }
            );
        } catch (error) {
            if (appliedCode) {
                codeData.code = previousCode;
                if (previousAutomatic) codeData.automatic = previousAutomatic;
            }
            if (previousAutomatic)
                this.syncAutomaticFeatureControls(codeData, previousAutomatic);
            reportRefusedEdit(error);
            this.refreshVisibleFeatureContent();
        }
    }
    private getSelectedCodeHistoryTarget(): TransactionHistoryTarget | null {
        if (this._featureCodeEdit.kind === 'unselected') return null;
        const font = window.currentFontModel;
        if (!font?.features) return null;
        const { type, key } = this._featureCodeEdit.item;
        if ((type === 'prefix' || type === 'class') && typeof key === 'string')
            return this.keyedHistoryTarget(type, key);
        if (type === 'feature' && typeof key === 'number') {
            return this.getFeatureHistoryTarget(
                font.features.features || [],
                key
            );
        }
        return null;
    }
    private getSelectedFeatureFieldPath(
        field: 'automatic' | 'code'
    ): (string | number)[] | null {
        if (this._featureCodeEdit.kind === 'unselected') return null;
        const { type, key } = this._featureCodeEdit.item;
        if (type === 'prefix' && typeof key === 'string')
            return ['features', 'prefixes', key, field];
        if (type === 'class' && typeof key === 'string')
            return ['features', 'classes', key, field];
        if (type === 'feature' && typeof key === 'number')
            return ['features', 'features', key, 1, field];
        return null;
    }
    private getSelectedAutomaticFlagPath(): (string | number)[] | null {
        return this.getSelectedFeatureFieldPath('automatic');
    }
    private getSelectedCodePath(): (string | number)[] | null {
        return this.getSelectedFeatureFieldPath('code');
    }
    private onAutomaticCheckboxChanged() {
        const autoCheckbox = document.getElementById(
            'feature-automatic-checkbox'
        ) as HTMLInputElement | null;
        if (autoCheckbox) {
            this.setSelectedAutomatic(
                autoCheckbox.checked,
                'Toggle automatic generation'
            );
        }
    }
    private runFeatureCodeTransaction(
        bridge: NonNullable<typeof window.patchSyncEngine>,
        label: string,
        historyTarget: ReturnType<
            FontInfoManager['getSelectedCodeHistoryTarget']
        >,
        operations: Array<{
            op: 'set';
            path: (string | number)[];
            oldValue: unknown;
            newValue: unknown;
        }>,
        afterApply?: () => void
    ): void {
        const compileMeta = {
            compileChangeSource: 'feature-code' as const,
            compileEditType: 'feature' as const
        };
        runBridgeTransaction(bridge, label, historyTarget, compileMeta, () => {
            bridge.applySyntheticChangeSet(label, operations, compileMeta);
            afterApply?.();
        });
    }
    private setSelectedAutomatic(nextAutomatic: boolean, label: string) {
        if (this._featureCodeEdit.kind === 'unselected') return;
        const codeData = this.codeDataFor(
            this._featureCodeEdit.item.type,
            this._featureCodeEdit.item.key
        );
        if (!codeData) return;
        const previousAutomatic = Boolean(codeData.automatic);
        if (previousAutomatic === nextAutomatic) return;
        const bridge = window.patchSyncEngine;
        const path = this.getSelectedAutomaticFlagPath();
        if (!bridge || !path) {
            console.warn(
                '[FontInfo] Missing patch bridge while toggling automatic feature generation'
            );
            return;
        }
        const historyTarget = this.getSelectedCodeHistoryTarget();
        try {
            this.runFeatureCodeTransaction(bridge, label, historyTarget, [
                {
                    op: 'set',
                    path,
                    oldValue: previousAutomatic,
                    newValue: nextAutomatic
                }
            ]);
        } catch (error) {
            this.syncAutomaticFeatureControls(codeData, previousAutomatic, {
                updateHeaderAndEditable: true
            });
            reportRefusedEdit(error);
            return;
        }
        // Update the indicator in the list
        this.loadAllLists();
        this.syncAutomaticFeatureControls(codeData, nextAutomatic, {
            updateHeaderAndEditable: true
        });
    }
    private syncAutomaticFeatureControls(
        codeData: Babelfont.PossiblyAutomaticCode,
        automatic: boolean,
        options?: { updateHeaderAndEditable?: boolean }
    ) {
        const syncedCodeData = { ...codeData, automatic };
        if (options?.updateHeaderAndEditable)
            this.updateFeatureSourceHeader(syncedCodeData);
        this.updateAutomaticControl(syncedCodeData);
        if (options?.updateHeaderAndEditable)
            this.setFeatureEditorEditable(!automatic);
        const autoCheckbox = document.getElementById(
            'feature-automatic-checkbox'
        ) as HTMLInputElement | null;
        if (autoCheckbox) autoCheckbox.checked = automatic;
    }
    private reorderFeaturesList(
        originalDraggedIndex: number,
        insertionIndex: number
    ) {
        const font = window.currentFontModel;
        if (!font || !font.features || !font.features.features) return;
        const features = font.features.features;
        const adjustedTargetIndex =
            originalDraggedIndex < insertionIndex
                ? insertionIndex - 1
                : insertionIndex;
        const historyTarget = this.getFeatureHistoryTarget(
            features,
            originalDraggedIndex
        );
        if (adjustedTargetIndex === originalDraggedIndex) return;
        const bridge = window.patchSyncEngine;
        let movedFeature;
        try {
            runBridgeTransaction(
                bridge,
                'Reorder features',
                historyTarget,
                {
                    compileChangeSource: 'feature-code',
                    compileEditType: 'feature'
                },
                () => {
                    // Reorder features in the font model
                    [movedFeature] = features.splice(originalDraggedIndex, 1);
                    features.splice(adjustedTargetIndex, 0, movedFeature);
                }
            );
        } catch (error) {
            reportRefusedEdit(error);
            this.loadFeaturesList();
            return;
        }
        if (!movedFeature) return;
        // Mark font as dirty
        if (!bridge && window.fontManager?.currentFont)
            window.fontManager.currentFont.markDirty();
        // Remember the dragged feature tag to re-select it
        const draggedFeatureTag = movedFeature[0];
        // Reload the list
        this.loadFeaturesList();
        // Re-select the moved feature
        const newIndex = features.findIndex(
            ([tag]) => tag === draggedFeatureTag
        );
        if (newIndex >= 0) this.selectItem('feature', newIndex);
    }
    private initFeatureStructureControls() {
        this.featuresTab
            ?.querySelectorAll<HTMLButtonElement>('[data-features-action]')
            .forEach((button) => {
                button.addEventListener('mousedown', (event) => {
                    event.preventDefault();
                });
                button.addEventListener('click', () => {
                    const type = button.dataset.featuresType as FeatureItemType;
                    if (button.dataset.featuresAction === 'add')
                        void this.addFeatureItem(type);
                    else if (
                        this._featureCodeEdit.kind !== 'unselected' &&
                        this._featureCodeEdit.item.type === type
                    ) {
                        void this.deleteFeatureItem(
                            type,
                            this._featureCodeEdit.item.key
                        );
                    }
                });
            });
        this.featuresTab
            ?.querySelector('#feature-keep-code-button')
            ?.addEventListener('click', () =>
                this.setSelectedAutomatic(false, 'Keep my code')
            );
        this.featuresTab
            ?.querySelector('#feature-tag-issue-rename')
            ?.addEventListener('click', () => {
                if (
                    this._featureCodeEdit.kind !== 'unselected' &&
                    this._featureCodeEdit.item.type === 'feature'
                ) {
                    this.startRenameItem(
                        'feature',
                        this._featureCodeEdit.item.key
                    );
                }
            });
        this.refreshStructureButtons();
    }
    private refreshStructureButtons() {
        const selectedType =
            this._featureCodeEdit.kind === 'unselected'
                ? null
                : this._featureCodeEdit.item.type;
        this.featuresTab
            ?.querySelectorAll<HTMLButtonElement>(
                '[data-features-action="remove"]'
            )
            .forEach((button) => {
                button.disabled = selectedType !== button.dataset.featuresType;
            });
    }
    /**
     * The code editor accepts input only for a selected item that is not
     * marked automatic. Nothing selected (such as a new font) or automatic
     * code makes it read-only.
     */
    private setFeatureEditorEditable(editable: boolean) {
        this.featuresEditor?.setReadOnly?.(!editable);
        document
            .getElementById('features-editor')
            ?.classList.toggle('is-read-only', !editable);
    }
    /**
     * The “Automatically Generated” checkbox is shown only for code that a
     * Counterpunch generator owns. Code that only the source file marks
     * automatic (a Glyphs leftover) gets a notice and “Keep my code” instead.
     */
    private updateAutomaticControl(codeData?: Babelfont.PossiblyAutomaticCode) {
        const hasGenerator = Boolean(codeData && generatorStamp(codeData));
        const label = this.featuresTab?.querySelector(
            '#feature-automatic-label'
        ) as HTMLElement | null;
        if (label) label.hidden = !hasGenerator;
        const notice = this.featuresTab?.querySelector(
            '#feature-automatic-notice'
        ) as HTMLElement | null;
        if (!notice) return;
        const sourceOnly = Boolean(
            codeData && !hasGenerator && codeData.automatic
        );
        const message = sourceOnly
            ? 'Marked automatic in the source file. Glyphs rebuilds this code when it opens the file. Counterpunch doesn’t. To edit the code, click “Keep my code”.'
            : null;
        notice.hidden = !message;
        const text = notice.querySelector('.feature-header-notice-text');
        if (text) text.textContent = message || '';
        const keepButton = notice.querySelector(
            '#feature-keep-code-button'
        ) as HTMLElement | null;
        if (keepButton) keepButton.hidden = !sourceOnly;
    }
    private updateFeatureTagIssue() {
        const issue = this.featuresTab?.querySelector(
            '#feature-tag-issue'
        ) as HTMLElement | null;
        if (!issue) return;
        const tag =
            this._featureCodeEdit.kind !== 'unselected' &&
            this._featureCodeEdit.item.type === 'feature'
                ? this._featureCodeEdit.featureTag
                : null;
        const check = tag === null ? null : validateFeatureTag(tag);
        const flagged = !!check && check.level !== 'ok';
        issue.hidden = !flagged;
        issue.dataset.level = flagged ? check.level : '';
        const text = issue.querySelector('.feature-header-notice-text');
        if (text) text.textContent = flagged ? check.message : '';
    }
    private codeDataFor(
        type: FeatureItemType,
        key: string | number
    ): Babelfont.PossiblyAutomaticCode | undefined {
        const features = window.currentFontModel?.features;
        if (!features) return undefined;
        if (type === 'prefix') return features.prefixes?.[String(key)];
        if (type === 'class') return features.classes?.[String(key)];
        return typeof key === 'number'
            ? features.features?.[key]?.[1]
            : undefined;
    }
    private featureItemNames(type: FeaNamedKind): string[] {
        const features = window.currentFontModel?.features;
        return Object.keys(
            (type === 'prefix' ? features?.prefixes : features?.classes) || {}
        );
    }
    /** “prefix “x””, “class “@x”” or “feature “liga”” for messages. */
    private featureItemDisplayName(
        type: FeatureItemType,
        key: string | number
    ): string {
        if (type === 'feature') {
            const tag =
                window.currentFontModel?.features?.features?.[Number(key)]?.[0];
            return `feature “${tag ?? ''}”`;
        }
        return type === 'class' ? `class “@${key}”` : `prefix “${key}”`;
    }
    /** True while Counterpunch would regenerate this code on its own. */
    private isManagedGeneratedCode(
        codeData: Babelfont.PossiblyAutomaticCode
    ): boolean {
        return Boolean(
            codeData.automatic &&
            generatorStamp(codeData) &&
            window.currentFontModel?.counterpunchManagesFeatures
        );
    }
    /** History target in the key format of `getHistoryScopeTarget()`. */
    private keyedHistoryTarget(
        type: FeaNamedKind,
        key: string
    ): TransactionHistoryTarget {
        return { type, key: `${type}:${key}`, label: key };
    }
    /**
     * Apply a structural change (add, delete, rename, duplicate) to the live
     * features model in one undo step. The model records every mutation the
     * callback makes, so the sync document gets granular operations.
     * `historyTarget` is the item selected afterwards, so that undo in the
     * panel reaches the change.
     */
    private commitFeatureStructureChange(options: {
        label: string;
        historyTarget: TransactionHistoryTarget | null;
        mutate: (features: Babelfont.Features) => void;
        select: { type: FeatureItemType; key: string | number } | null;
        removed?: { type: FeatureItemType; key: string | number };
    }): void {
        const font = window.currentFontModel;
        if (!font) return;
        // A pending code edit belongs to the item that is selected now.
        if (this._featureCodeEdit.kind === 'dirty-debouncing')
            this.commitFeatureCodeChanges();
        const bridge = window.patchSyncEngine;
        window.fontManager?.setEditingCompileContext?.('feature-code', null);
        try {
            runBridgeTransaction(
                bridge,
                options.label,
                options.historyTarget,
                {
                    compileChangeSource: 'feature-code',
                    compileEditType: 'feature'
                },
                () => {
                    if (!font.features) {
                        font.features = {
                            prefixes: {},
                            classes: {},
                            features: []
                        };
                    }
                    options.mutate(font.features);
                }
            );
        } catch (error) {
            reportRefusedEdit(error);
            this.loadAllLists();
            return;
        }
        if (!bridge) window.fontManager?.currentFont?.markDirty('feature-code');
        if (
            options.removed &&
            this.isFeatureErrorTarget(options.removed.type, options.removed.key)
        ) {
            this.clearFeatureErrorMarker();
            this.featureErrorTarget = null;
            this.featureErrorIssue = null;
        }
        this.transitionFeatureCodeEdit({ kind: 'unselected' });
        this.loadAllLists();
        if (options.select) {
            this.closePluginSettingsForm();
            this.selectItem(options.select.type, options.select.key, true);
        } else if (this._featureCodeEdit.kind === 'unselected')
            this.clearEditor();
    }
    private async addFeatureItem(type: FeatureItemType): Promise<void> {
        if (type === 'feature') {
            await this.addFeature();
            return;
        }
        const name = uniqueFeaName(type, this.featureItemNames(type));
        this.commitFeatureStructureChange({
            label: type === 'prefix' ? 'Add prefix' : 'Add class',
            historyTarget: this.keyedHistoryTarget(type, name),
            mutate: (features) => {
                const entry = { code: '', automatic: false };
                if (type === 'prefix') {
                    if (features.prefixes) features.prefixes[name] = entry;
                    else features.prefixes = { [name]: entry };
                } else if (features.classes) features.classes[name] = entry;
                else features.classes = { [name]: entry };
            },
            select: { type, key: name }
        });
        this.startRenameItem(type, name);
    }
    private async addFeature(): Promise<void> {
        const fontBefore = window.currentFontModel;
        if (!fontBefore) return;
        const tag = await showFeatureTagDialog({
            title: 'Add Feature',
            confirmLabel: 'Add'
        });
        if (tag === null || window.currentFontModel !== fontBefore) return;
        const features = window.currentFontModel?.features?.features || [];
        const selected =
            this._featureCodeEdit.kind !== 'unselected' &&
            this._featureCodeEdit.item.type === 'feature' &&
            typeof this._featureCodeEdit.item.key === 'number'
                ? this._featureCodeEdit.item.key
                : -1;
        const index = selected >= 0 ? selected + 1 : features.length;
        const entry: [string, Babelfont.PossiblyAutomaticCode] = [
            tag,
            { code: '', automatic: false }
        ];
        const nextFeatures = [
            ...features.slice(0, index),
            entry,
            ...features.slice(index)
        ];
        this.commitFeatureStructureChange({
            label: 'Add feature',
            historyTarget: this.getFeatureHistoryTarget(nextFeatures, index),
            mutate: (doc) => {
                if (doc.features) doc.features.splice(index, 0, entry);
                else doc.features = [entry];
            },
            select: { type: 'feature', key: index }
        });
        this.featuresEditor?.focus?.();
    }
    private duplicateFeatureItem(type: FeatureItemType, key: string | number) {
        const codeData = this.codeDataFor(type, key);
        if (!codeData) return;
        const copy = cloneJsonValue(codeData);
        copy.automatic = false;
        // A generator owns only its own block, never a copy of it.
        if (copy.format_specific) delete copy.format_specific[GENERATOR_KEY];
        if (type === 'feature') {
            const features = window.currentFontModel?.features?.features || [];
            const index = Number(key);
            const tag = features[index]?.[0];
            if (tag === undefined) return;
            const entry: [string, Babelfont.PossiblyAutomaticCode] = [
                tag,
                copy
            ];
            const nextFeatures = [
                ...features.slice(0, index + 1),
                entry,
                ...features.slice(index + 1)
            ];
            this.commitFeatureStructureChange({
                label: 'Duplicate feature',
                historyTarget: this.getFeatureHistoryTarget(
                    nextFeatures,
                    index + 1
                ),
                mutate: (doc) => {
                    doc.features.splice(index + 1, 0, entry);
                },
                select: { type: 'feature', key: index + 1 }
            });
            return;
        }
        const name = uniqueFeaName(`${key}_copy`, this.featureItemNames(type));
        this.commitFeatureStructureChange({
            label: type === 'prefix' ? 'Duplicate prefix' : 'Duplicate class',
            historyTarget: this.keyedHistoryTarget(type, name),
            mutate: (doc) => {
                if (type === 'prefix') doc.prefixes[name] = copy;
                else doc.classes[name] = copy;
            },
            select: { type, key: name }
        });
    }
    private featureRecordMap(
        type: FeaNamedKind,
        features?: {
            prefixes?: Record<string, Babelfont.PossiblyAutomaticCode>;
            classes?: Record<string, Babelfont.PossiblyAutomaticCode>;
        } | null
    ): Record<string, Babelfont.PossiblyAutomaticCode> | undefined {
        const source = features ?? window.currentFontModel?.features;
        return type === 'prefix' ? source?.prefixes : source?.classes;
    }
    private async deleteFeatureItem(
        type: FeatureItemType,
        key: string | number
    ): Promise<void> {
        const fontBefore = window.currentFontModel;
        if (!fontBefore) return;
        const codeData = this.codeDataFor(type, key);
        if (!codeData) return;
        const expectedFeatureEntry =
            type === 'feature'
                ? (fontBefore.features?.features?.[Number(key)] ?? null)
                : null;
        const displayName = this.featureItemDisplayName(type, key);
        const matchesLiveNamedItem = (
            namedType: FeaNamedKind,
            itemName: string
        ): boolean => {
            const map = this.featureRecordMap(namedType, fontBefore.features);
            return (
                !!map &&
                unwrapLiveMutableValue(map[itemName]) ===
                    unwrapLiveMutableValue(codeData)
            );
        };
        if (this.isManagedGeneratedCode(codeData)) {
            const choice = await showChoiceDialog(
                'Delete Generated Code',
                `Counterpunch generates the ${displayName} and adds it again after the next glyph change. Turn off “Automatically Generated” to keep it as your own code, or delete it anyway.`,
                [
                    { id: 'cancel', label: 'Cancel' },
                    { id: 'turn-off', label: 'Turn Off Automatic' },
                    { id: 'delete', label: 'Delete', style: 'danger' }
                ]
            );
            if (window.currentFontModel !== fontBefore) return;
            if (choice === 'turn-off') {
                if (type === 'feature') {
                    const currentFeatures = fontBefore.features?.features || [];
                    const expectedRaw = expectedFeatureEntry
                        ? unwrapLiveMutableValue(expectedFeatureEntry)
                        : null;
                    const currentIndex = expectedRaw
                        ? currentFeatures.findIndex(
                              (entry) =>
                                  unwrapLiveMutableValue(entry) === expectedRaw
                          )
                        : -1;
                    if (currentIndex < 0) return;
                    this.closePluginSettingsForm();
                    this.selectItem(type, currentIndex);
                } else {
                    if (!matchesLiveNamedItem(type, String(key))) return;
                    this.closePluginSettingsForm();
                    this.selectItem(type, key);
                }
                this.setSelectedAutomatic(
                    false,
                    'Turn off automatic generation'
                );
                return;
            }
            if (choice !== 'delete') return;
        } else {
            const confirmed = await new Promise<boolean>((resolve) =>
                this.showDeleteConfirmDialog(
                    `Delete the ${displayName}?`,
                    resolve
                )
            );
            if (!confirmed || window.currentFontModel !== fontBefore) return;
        }
        if (type === 'feature') {
            const features = fontBefore.features?.features || [];
            const expectedRaw = expectedFeatureEntry
                ? unwrapLiveMutableValue(expectedFeatureEntry)
                : null;
            const index = expectedRaw
                ? features.findIndex(
                      (entry) => unwrapLiveMutableValue(entry) === expectedRaw
                  )
                : -1;
            if (index < 0 || !features[index]) return;
            const remaining = features.filter((_, i) => i !== index);
            const neighbor = Math.min(index, remaining.length - 1);
            this.commitFeatureStructureChange({
                label: 'Delete feature',
                historyTarget:
                    neighbor >= 0
                        ? this.getFeatureHistoryTarget(remaining, neighbor)
                        : null,
                mutate: (doc) => {
                    doc.features.splice(index, 1);
                },
                select: neighbor >= 0 ? { type, key: neighbor } : null,
                removed: { type, key: index }
            });
            return;
        }
        const name = String(key);
        if (!matchesLiveNamedItem(type, name)) return;
        const names = this.featureItemNames(type);
        const position = names.indexOf(name);
        const neighbor = names[position + 1] ?? names[position - 1];
        this.commitFeatureStructureChange({
            label: type === 'prefix' ? 'Delete prefix' : 'Delete class',
            historyTarget:
                neighbor === undefined
                    ? null
                    : this.keyedHistoryTarget(type, neighbor),
            mutate: (doc) => {
                delete this.featureRecordMap(type, doc)?.[name];
            },
            select: neighbor === undefined ? null : { type, key: neighbor },
            removed: { type, key: name }
        });
    }
    private startRenameItem(type: FeatureItemType, key: string | number) {
        if (type === 'feature') {
            void this.renameFeature(Number(key));
            return;
        }
        const item = (
            type === 'prefix' ? this.prefixListItems : this.classListItems
        ).get(String(key));
        const nameSpan = item?.querySelector(
            '.feature-name'
        ) as HTMLElement | null;
        if (!item || !nameSpan) return;
        const oldName = String(key);
        const input = createEl('input', 'feature-rename-input');
        input.type = 'text';
        input.value = oldName;
        input.spellcheck = false;
        input.setAttribute('aria-label', `Name of the ${type}`);
        const error = createEl('div', 'feature-rename-error');
        error.hidden = true;
        const wasDraggable = item.draggable;
        item.draggable = false;
        nameSpan.replaceWith(input);
        item.insertAdjacentElement('afterend', error);
        const validate = (): string | null => {
            const message = validateFeaName(
                input.value,
                type,
                this.featureItemNames(type),
                oldName
            );
            error.hidden = !message;
            error.textContent = message || '';
            input.setAttribute('aria-invalid', message ? 'true' : 'false');
            return message;
        };
        let finished = false;
        const finish = (commit: boolean) => {
            if (finished) return;
            finished = true;
            const nextName = input.value;
            input.replaceWith(nameSpan);
            error.remove();
            item.draggable = wasDraggable;
            if (commit && nextName !== oldName)
                void trackPendingCommit(
                    this.renameNamedItem(type, oldName, nextName)
                );
        };
        for (const eventName of ['click', 'dblclick', 'mousedown']) {
            input.addEventListener(eventName, (event) =>
                event.stopPropagation()
            );
        }
        input.addEventListener('input', () => validate());
        input.addEventListener('keydown', (event) => {
            event.stopPropagation();
            if (event.key === 'Enter') {
                event.preventDefault();
                if (!validate()) finish(true);
            } else if (event.key === 'Escape') {
                event.preventDefault();
                finish(false);
            }
        });
        input.addEventListener('blur', () => finish(!validate()));
        input.focus();
        input.select();
    }
    private async renameNamedItem(
        type: FeaNamedKind,
        oldName: string,
        newName: string
    ): Promise<void> {
        const fontBefore = window.currentFontModel;
        const features = fontBefore?.features;
        const codeData = this.codeDataFor(type, oldName);
        if (!fontBefore || !features || !codeData) return;
        if (
            validateFeaName(newName, type, this.featureItemNames(type), oldName)
        )
            return;
        let updateReferences = false;
        if (type === 'class') {
            const plan = planClassReferenceRename(features, oldName, newName);
            if (plan.count > 0) {
                const references =
                    plan.count === 1
                        ? '1 reference'
                        : `${plan.count} references`;
                const items =
                    plan.edits.length === 1
                        ? '1 item'
                        : `${plan.edits.length} items`;
                const choice = await showChoiceDialog(
                    'Rename Class',
                    `Update ${references} to “@${oldName}” in ${items}?`,
                    [
                        { id: 'cancel', label: 'Cancel' },
                        { id: 'keep', label: 'Don’t Update' },
                        { id: 'update', label: 'Update', style: 'primary' }
                    ]
                );
                if (choice !== 'keep' && choice !== 'update') return;
                if (window.currentFontModel !== fontBefore) return;
                updateReferences = choice === 'update';
            }
        }
        // Re-check live model after awaiting the dialog so concurrent
        // collaborator deletes/renames never crash or clobber.
        const liveMap = this.featureRecordMap(type);
        if (
            !liveMap ||
            !Object.prototype.hasOwnProperty.call(liveMap, oldName) ||
            Object.prototype.hasOwnProperty.call(liveMap, newName)
        ) {
            this.loadAllLists();
            return;
        }
        this.commitFeatureStructureChange({
            label: type === 'prefix' ? 'Rename prefix' : 'Rename class',
            historyTarget: this.keyedHistoryTarget(type, newName),
            mutate: (doc) => {
                const map = this.featureRecordMap(type, doc);
                if (
                    !map ||
                    !Object.prototype.hasOwnProperty.call(map, oldName) ||
                    Object.prototype.hasOwnProperty.call(map, newName)
                )
                    return;
                const entry = cloneJsonValue(map[oldName]);
                if (this.isManagedGeneratedCode(map[oldName]))
                    entry.automatic = false;
                delete map[oldName];
                map[newName] = entry;
                if (updateReferences && type === 'class') {
                    const freshPlan = planClassReferenceRename(
                        doc,
                        oldName,
                        newName
                    );
                    for (const edit of freshPlan.edits) {
                        if (edit.type === 'feature') {
                            const featureEntry = doc.features?.[edit.key];
                            if (featureEntry?.[1])
                                featureEntry[1].code = edit.code;
                        } else {
                            const target =
                                edit.type === 'prefix'
                                    ? doc.prefixes
                                    : doc.classes;
                            if (target?.[edit.key])
                                target[edit.key].code = edit.code;
                        }
                    }
                }
            },
            select: { type, key: newName },
            removed: { type, key: oldName }
        });
    }
    private async renameFeature(index: number): Promise<void> {
        const fontBefore = window.currentFontModel;
        const entry = fontBefore?.features?.features?.[index];
        if (!fontBefore || !entry) return;
        const [oldTag, codeData] = entry;
        const tag = await showFeatureTagDialog({
            title: 'Rename Feature',
            confirmLabel: 'Rename',
            initialTag: oldTag
        });
        if (window.currentFontModel !== fontBefore) return;
        const features = fontBefore.features?.features;
        const currentIndex = features ? features.indexOf(entry) : -1;
        if (
            tag === null ||
            tag === oldTag ||
            !features ||
            currentIndex < 0 ||
            features[currentIndex]?.[0] !== oldTag
        )
            return;
        const nextCode = cloneJsonValue(codeData);
        if (this.isManagedGeneratedCode(codeData)) nextCode.automatic = false;
        const nextEntry: [string, Babelfont.PossiblyAutomaticCode] = [
            tag,
            nextCode
        ];
        const nextFeatures = features.map((existing, i) =>
            i === currentIndex ? nextEntry : existing
        );
        this.commitFeatureStructureChange({
            label: 'Rename feature',
            historyTarget: this.getFeatureHistoryTarget(
                nextFeatures,
                currentIndex
            ),
            mutate: (doc) => {
                doc.features.splice(currentIndex, 1, nextEntry);
            },
            select: { type: 'feature', key: currentIndex },
            removed: { type: 'feature', key: currentIndex }
        });
    }
    private getFeatureHistoryTarget(
        features: Array<[string, Babelfont.PossiblyAutomaticCode]>,
        featureIndex: number
    ): TransactionHistoryTarget | null {
        const featureEntry = features[featureIndex];
        if (!featureEntry) return null;
        const tag = String(featureEntry[0] ?? '');
        if (!tag) return null;
        let occurrence = 0;
        for (let index = 0; index <= featureIndex; index++) {
            if (String(features[index]?.[0] ?? '') === tag) occurrence += 1;
        }
        return {
            type: 'feature',
            key: `feature:${tag}:${occurrence}`,
            label: occurrence > 1 ? `${tag} #${occurrence}` : tag
        };
    }
    /**
     * Update editor theme when app theme changes
     */
    updateEditorTheme(theme: 'light' | 'dark') {
        if (this.featuresEditor) {
            const aceTheme =
                theme === 'light'
                    ? 'ace/theme/tomorrow'
                    : 'ace/theme/tomorrow_night';
            this.featuresEditor.setTheme(aceTheme);
        }
    }
    /** Show feature code that something other than this editor changed. */
    refreshFeatureCode(): void {
        this.tabSyncState.set('features', 'pending-sync');
        if (this.currentTab !== 'features') return;
        if (this.isFontInfoHidden()) {
            this.pendingHiddenFontModelSync = true;
            return;
        }
        // Unsaved typing comes first; committing it gets here again.
        if (this._featureCodeEdit.kind === 'dirty-debouncing') return;
        if (this.showsCurrentFeatureCode()) this.markTabFresh('features');
        else this.scheduleVisibleTabRefresh('features');
    }
    /** Whether the lists and the editor match the font, as after own edits. */
    private showsCurrentFeatureCode(): boolean {
        const features = window.currentFontModel?.features;
        if (!features || this._featureCodeEdit.kind === 'unselected')
            return false;
        const { type, key } = this._featureCodeEdit.item;
        const tags = (features.features ?? []).map(([tag]) => tag);
        const entry =
            type === 'feature'
                ? features.features?.[key as number]?.[1]
                : (type === 'class' ? features.classes : features.prefixes)?.[
                      key
                  ];
        const isSame = (shown: Iterable<string>, current: string[]) =>
            JSON.stringify([...shown]) === JSON.stringify(current);
        return (
            this.featuresEditor?.getValue() === entry?.code &&
            isSame(
                this.prefixCodeData.keys(),
                Object.keys(features.prefixes ?? {})
            ) &&
            isSame(
                this.classCodeData.keys(),
                Object.keys(features.classes ?? {})
            ) &&
            isSame(
                [...this.featureCodeData]
                    .sort(([a], [b]) => a - b)
                    .map(([, { tag }]) => tag),
                tags
            )
        );
    }
    refreshVisibleContentForExternalSync() {
        this.onFontModelSynced();
    }
}

// Create singleton instance
const fontInfoManager = new FontInfoManager();
window.addEventListener('compilefiltersregistered', () => {
    fontInfoManager.reloadCompileFiltersIfVisible();
});

// Export for global access
(window as any).fontInfoManager = fontInfoManager;

// Initialize when DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => fontInfoManager.init());
} else fontInfoManager.init();

export { fontInfoManager };
