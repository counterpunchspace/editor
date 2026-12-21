import tippy, { type Instance } from 'tippy.js';
import type { QaLabel } from './auto-qa-matcher';
import { isCorpusQaLabel } from './auto-qa-matcher';
import { getTheme } from '../tippy-utils';
import { createEl } from '../ui/dom';

let autoQaTippy: Instance | null = null;

const AUTO_QA_EXPLAINER =
    'Compared with similar glyphs in open-source fonts. Suggestions only.';

/**
 * Property-panel Auto QA control: a bordered warning icon, hidden when
 * there are no labels. Hover shows a tippy with the hints and a short
 * explainer. Does not offer auto-fix.
 */
export function renderAutoQaWidget(labels: QaLabel[]): HTMLElement | null {
    destroyAutoQaTippy();
    if (labels.length === 0) {
        return null;
    }

    const widget = createEl(
        'div',
        'glyph-property-control glyph-auto-qa-widget'
    );
    widget.dataset.propertyField = 'auto-qa';

    const label = createEl('span', 'glyph-property-control-label', 'QA');
    label.title = 'Auto QA';
    widget.appendChild(label);

    widget.appendChild(
        createEl(
            'span',
            'material-symbols-outlined glyph-auto-qa-icon',
            'warning',
            {
                'role': 'img',
                'aria-label': 'Auto QA warnings'
            }
        )
    );

    autoQaTippy = tippy(widget, {
        content: buildAutoQaPopup(labels),
        allowHTML: true,
        interactive: true,
        trigger: 'mouseenter focus',
        appendTo: () => document.body,
        placement: 'top',
        theme: getTheme(),
        maxWidth: 360
    });

    return widget;
}

export function destroyAutoQaTippy(): void {
    autoQaTippy?.destroy();
    autoQaTippy = null;
}

export function buildAutoQaPopup(labels: QaLabel[]): HTMLElement {
    const root = createEl('div', 'info-popup-content glyph-auto-qa-popup');
    const list = createEl('ul', 'glyph-auto-qa-item-list');
    for (const item of labels) {
        const row = createEl(
            'li',
            'glyph-auto-qa-item',
            buildQaLabelParagraph(item)
        );
        row.dataset.kind = item.kind;
        row.dataset.missing = item.missing;
        list.appendChild(row);
    }
    root.appendChild(list);

    if (!labels.some(isCorpusQaLabel)) {
        return root;
    }
    root.appendChild(
        createEl(
            'div',
            'glyph-auto-qa-explainer',
            createEl('p', undefined, AUTO_QA_EXPLAINER)
        )
    );
    return root;
}

function buildQaLabelParagraph(label: QaLabel): HTMLParagraphElement {
    const paragraph = document.createElement('p');
    if (label.kind === 'wrong_contour_direction') {
        const contours = label.n === 1 ? '1 contour' : `${label.n} contours`;
        const drawings = label.k === 1 ? '1 drawing' : `${label.k} drawings`;
        const verb = label.n === 1 ? 'runs' : 'run';
        paragraph.append(
            `${contours} in ${drawings} ${verb} the wrong way. ` +
                'In Counterpunch, outer contours run counter-clockwise and counters ' +
                'run clockwise, for TrueType and PostScript curves alike. ' +
                'Export reverses them for TrueType fonts, so they come out right. ' +
                'To fix a contour, right-click it and choose ',
            createEl('strong', undefined, 'Reverse path direction'),
            '.'
        );
        return paragraph;
    }
    const name = createEl('pre', undefined, label.displayName || label.missing);
    if (label.kind === 'wrong_component_order') {
        const base = createEl(
            'pre',
            undefined,
            label.relatedDisplayName || 'the base'
        );
        paragraph.append(
            'The mark ',
            name,
            ' usually comes after ',
            base,
            ', not before.'
        );
        return paragraph;
    }
    if (label.kind === 'missing_component') {
        paragraph.append(
            'Similar fonts usually include the component ',
            name,
            '. This glyph does not.'
        );
        return paragraph;
    }
    paragraph.append(
        'Similar fonts usually have an anchor named ',
        name,
        '. This glyph does not.'
    );
    return paragraph;
}
