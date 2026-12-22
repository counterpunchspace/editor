// Renders one AssistantChatSession into a root element. Every Assistant chat
// (the panel, the filter editor) uses this view, so they all look the same.

import tippy, { type Placement } from 'tippy.js';
import 'tippy.js/dist/tippy.css';
import '../../css/assistant-chat.css';
import { getTheme } from '../tippy-utils';
import { escapeHtml } from '../ui/escape-html';
import { rewriteHtmlAnchorsForDocs } from '../link-navigation';
import { renderFontDiffSummaryCard } from '../ui/font-diff-panel/font-diff-panel';
import { renderFontPreviewCard } from '../ui/font-diff-panel/font-preview-card';
import type { UsageMetrics } from '../assistant-config';
import type {
    AssistantChatSession,
    ChatAssistantEntry,
    ChatToolCallRecord,
    ChatTranscriptEntry,
    ChatTurnItem
} from './chat-session';

export { escapeHtml };

const PYTHON_HIGHLIGHT_RULES: ReadonlyArray<[RegExp, string]> = [
    // Triple-quoted strings (must come before single-line strings)
    [
        /(&quot;&quot;&quot;[\s\S]*?&quot;&quot;&quot;|&#x27;&#x27;&#x27;[\s\S]*?&#x27;&#x27;&#x27;)/g,
        'color:var(--accent-orange)'
    ],
    [/(#[^\n]*)/g, 'color:var(--accent-green);font-style:italic'],
    // F-strings (before regular strings)
    [
        /(f&quot;[^&]*?&quot;|f&#x27;[^&]*?&#x27;)/g,
        'color:var(--accent-magenta)'
    ],
    [/(&quot;[^&]*?&quot;|&#x27;[^&]*?&#x27;)/g, 'color:var(--accent-orange)'],
    [
        /\b(def|class|if|elif|else|for|while|import|from|as|return|yield|try|except|finally|raise|with|pass|break|continue|and|or|not|in|is|lambda|async|await|True|False|None|self|del|global|nonlocal|assert)\b/g,
        'color:var(--accent-blue);font-weight:bold'
    ],
    [
        /\b(print|len|range|int|str|float|list|dict|set|tuple|type|open|map|filter|zip|enumerate|sorted|reversed|abs|min|max|sum|any|all|isinstance|hasattr|getattr|setattr|super|property|staticmethod|classmethod|object|__init__|__str__|__repr__|__len__|__getitem__|__setitem__|__delitem__|__iter__|__next__|__enter__|__exit__)\b/g,
        'color:var(--accent-cyan)'
    ],
    [/\b(\d+\.?\d*)\b/g, 'color:var(--accent-magenta)']
];

export function highlightPython(code: string): string {
    return PYTHON_HIGHLIGHT_RULES.reduce(
        (html, [pattern, style]) =>
            html.replace(pattern, `<span style="${style}">$1</span>`),
        escapeHtml(code)
    );
}

/** Dev-mode token and cost summary. */
export function formatUsageMetrics(
    usage: UsageMetrics | null | undefined
): string {
    if (!usage) return '';
    const parts: string[] = [];
    if (usage.prompt_tokens != null) parts.push(`in: ${usage.prompt_tokens}`);
    if (usage.completion_tokens != null)
        parts.push(`out: ${usage.completion_tokens}`);
    if (usage.cached_tokens != null)
        parts.push(`cached: ${usage.cached_tokens}`);
    if (usage.total_cost != null) parts.push(`$${usage.total_cost.toFixed(6)}`);
    else if (usage.cost_eur_cents != null)
        parts.push(`${usage.cost_eur_cents}c`);
    return parts.length > 0 ? parts.join(' · ') : '';
}

const ALLOWED_MARKDOWN_TAGS = new Set(
    'a b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i input kbd li ol p pre s span strong sub summary sup table tbody td th thead tr u ul'.split(
        ' '
    )
);

const STRIP_SUBTREE_TAGS = new Set(
    'base embed form iframe link math meta noscript object script style svg template title'.split(
        ' '
    )
);

const ALLOWED_MARKDOWN_ATTRS: Record<string, ReadonlySet<string>> = {
    a: new Set(['href', 'title', 'target', 'rel']),
    code: new Set(['class']),
    pre: new Set(['class']),
    td: new Set(['align', 'colspan', 'rowspan']),
    th: new Set(['align', 'colspan', 'rowspan']),
    ol: new Set(['start']),
    input: new Set(['type', 'checked', 'disabled'])
};

const SAFE_LINK_SCHEMES = new Set(['http', 'https', 'mailto', 'docs']);

function isSafeMarkdownHref(raw: string): boolean {
    const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
    if (!cleaned || cleaned.startsWith('#')) {
        return true;
    }
    const schemeMatch = cleaned.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
    if (!schemeMatch) {
        return !cleaned.startsWith('//');
    }
    return SAFE_LINK_SCHEMES.has(schemeMatch[1].toLowerCase());
}

function sanitizeMarkdownNode(node: Node): void {
    for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
            continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) {
            child.parentNode?.removeChild(child);
            continue;
        }
        const element = child as Element;
        const tag = element.tagName.toLowerCase();
        if (STRIP_SUBTREE_TAGS.has(tag)) {
            element.remove();
            continue;
        }
        if (!ALLOWED_MARKDOWN_TAGS.has(tag)) {
            sanitizeMarkdownNode(element);
            element.replaceWith(...Array.from(element.childNodes));
            continue;
        }
        if (tag === 'input') {
            if (element.getAttribute('type')?.toLowerCase() !== 'checkbox') {
                element.remove();
                continue;
            }
            element.setAttribute('disabled', '');
        }
        const allowedAttrs = ALLOWED_MARKDOWN_ATTRS[tag];
        for (const attr of Array.from(element.attributes)) {
            const name = attr.name.toLowerCase();
            if (name.startsWith('on') || !allowedAttrs?.has(name)) {
                element.removeAttribute(attr.name);
            }
        }
        if (tag === 'a') {
            const href = element.getAttribute('href');
            if (href !== null && !isSafeMarkdownHref(href)) {
                element.removeAttribute('href');
            }
            if (element.getAttribute('target') === '_blank') {
                element.setAttribute('rel', 'noopener noreferrer');
            }
        }
        sanitizeMarkdownNode(element);
    }
}

function sanitizeMarkdownHtml(html: string): string {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    sanitizeMarkdownNode(doc.body);
    return doc.body.innerHTML;
}

function renderMarkdown(text: string): string {
    return typeof marked !== 'undefined'
        ? rewriteHtmlAnchorsForDocs(sanitizeMarkdownHtml(marked.parse(text)))
        : escapeHtml(text);
}

/** A Tippy popup whose content is rebuilt each time it opens. */
export function attachChatPopup(
    button: HTMLElement,
    contentFactory: () => HTMLElement,
    placement: Placement = 'right',
    maxWidth = 520
): void {
    tippy(button, {
        content: contentFactory(),
        allowHTML: true,
        interactive: true,
        appendTo: document.body,
        maxWidth,
        placement,
        zIndex: 99999,
        theme: getTheme(),
        popperOptions: {
            modifiers: [
                {
                    name: 'preventOverflow',
                    options: { boundary: 'viewport', padding: 12 }
                }
            ]
        },
        onShow: (instance) => {
            instance.setContent(contentFactory());
        },
        onMount(instance) {
            const content = instance.popper.querySelector(
                '.tippy-content'
            ) as HTMLElement | null;
            if (content) {
                content.style.maxHeight = '70vh';
                content.style.overflowY = 'auto';
            }
        }
    });
}

function toolCallHasNoArguments(args: Record<string, unknown>): boolean {
    return Object.keys(args).length === 0;
}

function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    opts?: { className?: string; cssText?: string; text?: string },
    ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (opts?.className) node.className = opts.className;
    if (opts?.cssText) node.style.cssText = opts.cssText;
    if (opts?.text !== undefined) node.textContent = opts.text;
    if (children.length) node.append(...children);
    return node;
}

function createInfoButton(title: string, extraClass = ''): HTMLButtonElement {
    const button = el('button', {
        className: `assistant-tool-call-info-btn${extraClass ? ` ${extraClass}` : ''}`,
        text: 'ⓘ'
    });
    button.title = title;
    return button;
}

function createIconActionButton(
    icon: string,
    label: string,
    onClick: () => void
): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = `<span class="material-symbols-outlined">${escapeHtml(icon)}</span>`;
    button.addEventListener('click', onClick);
    return button;
}

function renderToolMetaContainer(
    headerHtml: string,
    toolResult: string
): HTMLElement {
    const container = el('div', {
        cssText:
            'font-size:11px;line-height:1.6;padding:4px;color:var(--text-primary);'
    });
    container.innerHTML = `${headerHtml}<hr style="margin:4px 0;border:none;border-top:1px solid var(--border-primary)"><pre style="margin:0;white-space:pre-wrap;word-break:break-word;font-size:10px">${escapeHtml(toolResult)}</pre>`;
    return container;
}

type PythonEditTexts = { old_text: string; new_text: string };

/** The text before and after a Python edit tool call, when it is one. */
export function pythonEditTexts(
    toolName: string,
    args: Record<string, unknown>,
    previousContent?: string
): PythonEditTexts | null {
    if (
        toolName === 'replace_python_text_in_editor' &&
        typeof args.old_text === 'string' &&
        typeof args.new_text === 'string'
    ) {
        return { old_text: args.old_text, new_text: args.new_text };
    }
    if (
        toolName === 'replace_python_document_in_editor' &&
        typeof previousContent === 'string' &&
        typeof args.content === 'string'
    ) {
        return { old_text: previousContent, new_text: args.content };
    }
    return null;
}

/** The ⓘ details of one tool call: arguments, result and edit actions. */
export function createToolCallDetailsElement(
    session: AssistantChatSession,
    toolName: string,
    args: Record<string, unknown>,
    toolResult: string,
    timeLabel: string,
    previousContent?: string
): HTMLElement {
    const argsHtml =
        toolName === 'execute_python_code' && typeof args.code === 'string'
            ? `<b>Arguments:</b><br><pre style="margin:4px 0 0 0;padding:8px;background:var(--background-hover);border-radius:4px;font-size:11px;line-height:1.5;overflow-x:auto;font-family:var(--font-families-mono);tab-size:4">${highlightPython(args.code)}</pre>`
            : `<b>Arguments:</b> ${escapeHtml(JSON.stringify(args, null, 2))}`;
    const metaEl = renderToolMetaContainer(
        `<b>Tool:</b> ${escapeHtml(toolName)}<br>${argsHtml}<br><b>Result:</b> ${toolResult.length} characters<br><b>Time:</b> ${escapeHtml(timeLabel)}<br>`,
        toolResult
    );

    const edit = pythonEditTexts(toolName, args, previousContent);
    if (edit && !toolResult.startsWith('Error:')) {
        addPythonDocumentToolActions(
            session,
            metaEl,
            edit,
            toolResult,
            previousContent
        );
    }
    return metaEl;
}

function addPythonDocumentToolActions(
    session: AssistantChatSession,
    metaEl: HTMLElement,
    args: PythonEditTexts,
    toolResult: string,
    previousContent?: string
): void {
    const revision = toolResult.match(/^Revision: (.+)$/m)?.[1];
    const target = session.target;
    if (!revision || !target) return;

    const actions = el('div', {
        cssText: 'display:flex;gap:4px;margin-top:6px;align-items:center;'
    });
    const status = el('span', { cssText: 'font-size:10px;' });

    if (target.reveal) {
        const reveal = target.reveal;
        actions.appendChild(
            createIconActionButton(reveal.icon, reveal.label, () =>
                reveal.run()
            )
        );
    }

    const revertButton = createIconActionButton(
        'undo',
        'Revert this Assistant edit',
        () => {
            if (!session.editPermissions().documentEdits) {
                status.textContent = `${session.profile.editDisabledHint} before reverting.`;
                return;
            }
            let currentRevision: string | null = null;
            try {
                currentRevision = target.getDocumentState().revision;
            } catch {
                currentRevision = null;
            }
            if (currentRevision !== revision) {
                status.textContent = `The script changed since this Assistant edit. Use the ${target.label} recovery controls instead.`;
                return;
            }
            try {
                const restored =
                    typeof previousContent === 'string'
                        ? target.replaceContent(previousContent, revision)
                        : target.replaceExactText(
                              args.new_text,
                              args.old_text,
                              revision
                          );
                session.markDocumentRead(restored.revision);
                revertButton.disabled = true;
                status.textContent = 'Assistant edit reverted, not saved.';
            } catch (error) {
                status.textContent = (error as Error).message;
            }
        }
    );

    actions.append(revertButton, status);
    metaEl.appendChild(actions);
}

function createToolCallOutputElement(
    toolName: string,
    toolResult: string,
    timeLabel: string
): HTMLElement {
    return renderToolMetaContainer(
        `<b>Tool:</b> ${escapeHtml(toolName)}<br><b>Time:</b> ${escapeHtml(timeLabel)}<br>`,
        toolResult
    );
}

function createTurnToolCallsElement(
    toolCalls: ChatToolCallRecord[]
): HTMLElement {
    const wrapper = el(
        'div',
        {
            cssText:
                'min-width:260px;max-width:420px;padding:4px;color:var(--text-primary);'
        },
        el('div', {
            cssText:
                'font-size:12px;font-weight:600;margin-bottom:8px;color:var(--text-primary);',
            text: 'Tool calls'
        })
    );

    if (toolCalls.length === 0) {
        wrapper.appendChild(
            el('div', {
                cssText: 'font-size:11px;color:var(--text-tertiary);',
                text: 'No tool calls recorded.'
            })
        );
        return wrapper;
    }

    for (const call of toolCalls) {
        const left = el(
            'div',
            { cssText: 'display:flex;align-items:center;gap:6px;' },
            el('span', {
                cssText:
                    'font-size:11px;font-family:var(--font-families-mono);color:var(--text-primary);',
                text: call.name
            })
        );

        const noArguments = toolCallHasNoArguments(call.args);
        if (noArguments) {
            const infoBtn = createInfoButton('Show tool output');
            attachChatPopup(infoBtn, () =>
                createToolCallOutputElement(
                    call.name,
                    call.result ?? '',
                    call.timeLabel ?? ''
                )
            );
            left.appendChild(infoBtn);
        }

        wrapper.appendChild(
            el(
                'div',
                {
                    cssText:
                        'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 0;border-top:1px solid var(--border-primary);'
                },
                left,
                el('span', {
                    cssText:
                        'font-size:10px;color:var(--text-tertiary);white-space:nowrap;',
                    text: noArguments
                        ? 'no arguments'
                        : `${Object.keys(call.args).length} args`
                })
            )
        );
    }
    return wrapper;
}

type PythonDiffRow = {
    type: 'context' | 'removed' | 'added' | 'omitted';
    oldLine?: number;
    newLine?: number;
    text: string;
};

export function createPythonLineDiffRows(
    oldText: string,
    newText: string
): PythonDiffRow[] {
    const oldLines = oldText.split(/\r?\n/);
    const newLines = newText.split(/\r?\n/);
    const lengths = Array.from(
        { length: oldLines.length + 1 },
        () => Array(newLines.length + 1).fill(0) as number[]
    );
    for (let oldIndex = oldLines.length - 1; oldIndex >= 0; oldIndex--) {
        for (let newIndex = newLines.length - 1; newIndex >= 0; newIndex--) {
            lengths[oldIndex][newIndex] =
                oldLines[oldIndex] === newLines[newIndex]
                    ? lengths[oldIndex + 1][newIndex + 1] + 1
                    : Math.max(
                          lengths[oldIndex + 1][newIndex],
                          lengths[oldIndex][newIndex + 1]
                      );
        }
    }

    const rows: PythonDiffRow[] = [];
    let oldIndex = 0;
    let newIndex = 0;
    while (oldIndex < oldLines.length || newIndex < newLines.length) {
        if (
            oldIndex < oldLines.length &&
            newIndex < newLines.length &&
            oldLines[oldIndex] === newLines[newIndex]
        ) {
            rows.push({
                type: 'context',
                oldLine: oldIndex + 1,
                newLine: newIndex + 1,
                text: oldLines[oldIndex]
            });
            oldIndex++;
            newIndex++;
        } else if (
            newIndex < newLines.length &&
            (oldIndex >= oldLines.length ||
                lengths[oldIndex][newIndex + 1] >
                    lengths[oldIndex + 1][newIndex])
        ) {
            rows.push({
                type: 'added',
                newLine: newIndex + 1,
                text: newLines[newIndex]
            });
            newIndex++;
        } else {
            rows.push({
                type: 'removed',
                oldLine: oldIndex + 1,
                text: oldLines[oldIndex]
            });
            oldIndex++;
        }
    }
    return collapsePythonDiffContextRows(rows);
}

function collapsePythonDiffContextRows(rows: PythonDiffRow[]): PythonDiffRow[] {
    const contextRadius = 2;
    const changedIndexes = rows
        .map((row, index) => (row.type === 'context' ? -1 : index))
        .filter((index) => index >= 0);
    if (changedIndexes.length === 0) return rows;

    const keep = new Set<number>();
    for (const changedIndex of changedIndexes) {
        for (
            let index = Math.max(0, changedIndex - contextRadius);
            index <= Math.min(rows.length - 1, changedIndex + contextRadius);
            index++
        ) {
            keep.add(index);
        }
    }

    const omitted = (count: number): PythonDiffRow => ({
        type: 'omitted',
        text: `${count} unchanged line${count === 1 ? '' : 's'} hidden`
    });
    const collapsed: PythonDiffRow[] = [];
    let omittedCount = 0;
    for (let index = 0; index < rows.length; index++) {
        if (keep.has(index) || rows[index].type !== 'context') {
            if (omittedCount > 0) {
                collapsed.push(omitted(omittedCount));
                omittedCount = 0;
            }
            collapsed.push(rows[index]);
        } else {
            omittedCount++;
        }
    }
    if (omittedCount > 0) collapsed.push(omitted(omittedCount));
    return collapsed;
}

/** A compact unified-style diff as text, e.g. for a chat message. */
export function formatPythonLineDiff(oldText: string, newText: string): string {
    return createPythonLineDiffRows(oldText, newText)
        .map((row) => {
            if (row.type === 'omitted') return `… ${row.text}`;
            const mark =
                row.type === 'added' ? '+' : row.type === 'removed' ? '-' : ' ';
            return `${mark} ${row.text}`;
        })
        .join('\n');
}

function renderPythonLineDiffRows(rows: PythonDiffRow[]): HTMLElement {
    return el(
        'div',
        { className: 'assistant-python-edit-diff-rows' },
        ...rows.map((row) =>
            el(
                'div',
                {
                    className: `assistant-python-edit-diff-row assistant-python-edit-diff-row-${row.type}`
                },
                el('span', {
                    className: 'assistant-python-edit-diff-marker',
                    text:
                        row.type === 'added'
                            ? `+${row.newLine || ''}`
                            : row.type === 'removed'
                              ? `-${row.oldLine || ''}`
                              : row.type === 'omitted'
                                ? '...'
                                : ` ${row.oldLine || row.newLine || ''}`
                }),
                el('span', { text: row.text })
            )
        )
    );
}

function createInlinePythonEditDiffElement(
    toolResult: string,
    edit: PythonEditTexts | null
): HTMLElement {
    const diffStart = /^@@ .+ @@$/m.exec(toolResult)?.index ?? -1;
    const summary = diffStart >= 0 ? toolResult.slice(0, diffStart).trim() : '';
    const children: HTMLElement[] = [
        el('div', {
            className: 'assistant-python-edit-diff-title',
            text: 'Python edit diff'
        })
    ];
    if (summary) {
        children.push(
            el('div', {
                className: 'assistant-python-edit-diff-summary',
                text: summary
            })
        );
    }
    children.push(
        edit
            ? renderPythonLineDiffRows(
                  createPythonLineDiffRows(edit.old_text, edit.new_text)
              )
            : el('pre', {
                  className: 'assistant-python-edit-diff-raw',
                  text: (diffStart >= 0
                      ? toolResult.slice(diffStart)
                      : toolResult
                  ).trim()
              })
    );
    return el('div', { className: 'assistant-python-edit-diff' }, ...children);
}

type TurnElements = {
    header: HTMLElement;
    body: HTMLElement;
    toolCalls: ChatToolCallRecord[];
    toolCallsButton: HTMLButtonElement | null;
};

type ItemElements = { main: HTMLElement; extra: HTMLElement | null };

/**
 * Renders a session's transcript into `root` and follows its events. The
 * root gets the `assistant-chat` class, which scopes the chat stylesheet;
 * the host supplies the input field and buttons.
 */
export class AssistantChatView {
    readonly root: HTMLElement;
    private session: AssistantChatSession;
    private subscriptions: Array<() => void> = [];
    private turns = new WeakMap<ChatAssistantEntry, TurnElements>();
    private items = new WeakMap<ChatTurnItem, ItemElements>();
    private statusEl: HTMLElement | null = null;

    constructor(root: HTMLElement, session: AssistantChatSession) {
        this.root = root;
        this.session = session;
        root.classList.add('assistant-chat');
        this.subscribe();
        this.render();
    }

    get currentSession(): AssistantChatSession {
        return this.session;
    }

    /** Rebuild the whole transcript from the session. */
    render(): void {
        this.turns = new WeakMap();
        this.items = new WeakMap();
        this.statusEl = null;
        this.root.replaceChildren();
        for (const entry of this.session.transcript) {
            this.appendEntry(entry);
        }
        this.setStatus(this.session.status);
        this.root.scrollTop = this.root.scrollHeight;
    }

    dispose(): void {
        this.unsubscribe();
        this.root.classList.remove('assistant-chat');
    }

    private subscribe(): void {
        const session = this.session;
        this.subscriptions = [
            session.on('entry-added', ({ entry }) => {
                const shouldScroll =
                    entry.kind !== 'assistant' || this.isNearBottom();
                this.appendEntry(entry);
                if (shouldScroll) {
                    this.root.scrollTop = this.root.scrollHeight;
                }
            }),
            session.on('item-added', ({ entry, item }) => {
                const shouldScroll =
                    item.kind === 'font-diff' || this.isNearBottom();
                this.appendItem(entry, item);
                if (shouldScroll) {
                    this.root.scrollTop = this.root.scrollHeight;
                }
            }),
            session.on('item-updated', ({ entry, item }) => {
                const shouldScroll = this.isNearBottom();
                this.updateItem(entry, item);
                if (shouldScroll) {
                    this.root.scrollTop = this.root.scrollHeight;
                }
            }),
            session.on('status', ({ text }) => this.setStatus(text)),
            session.on('reset', () => this.render())
        ];
    }

    private unsubscribe(): void {
        this.subscriptions.forEach((off) => off());
        this.subscriptions = [];
    }

    private isNearBottom(threshold = 150): boolean {
        const dist =
            this.root.scrollHeight -
            this.root.scrollTop -
            this.root.clientHeight;
        return dist < threshold;
    }

    /** Append to the root, keeping the status line last. */
    private appendToRoot(element: HTMLElement): void {
        if (this.statusEl?.parentElement === this.root) {
            this.root.insertBefore(element, this.statusEl);
        } else {
            this.root.appendChild(element);
        }
    }

    private setStatus(text: string | null): void {
        if (!text) {
            this.statusEl?.remove();
            this.statusEl = null;
            return;
        }
        if (!this.statusEl) {
            this.statusEl = el(
                'div',
                { className: 'assistant-thinking' },
                el('span', { className: 'spinner' }),
                el('span', { className: 'assistant-thinking-text' })
            );
            this.root.appendChild(this.statusEl);
        }
        const label = this.statusEl.querySelector('.assistant-thinking-text');
        if (label) label.textContent = text;
        this.root.scrollTop = this.root.scrollHeight;
    }

    private createHeader(icon: string, label: string): HTMLElement {
        return el(
            'div',
            { className: 'assistant-message-header' },
            el('span', { className: 'material-symbols-outlined', text: icon }),
            el('span', { text: label })
        );
    }

    private appendEntry(entry: ChatTranscriptEntry): void {
        if (entry.kind === 'assistant') {
            const header = this.createHeader('robot_2', 'Assistant');
            const body = el('div', { className: 'assistant-message-body' });
            this.turns.set(entry, {
                header,
                body,
                toolCalls: [],
                toolCallsButton: null
            });
            this.appendToRoot(
                el(
                    'div',
                    {
                        className:
                            'assistant-message assistant-message-assistant'
                    },
                    header,
                    body
                )
            );
            entry.items.forEach((item) => this.appendItem(entry, item));
            return;
        }
        const [className, icon, label] =
            entry.kind === 'user'
                ? [
                      `assistant-message assistant-message-user${entry.automatic ? ' assistant-message-automatic' : ''}`,
                      entry.automatic ? 'sync' : 'person',
                      entry.automatic ? 'Sent automatically' : 'You'
                  ]
                : [
                      'assistant-message assistant-message-error',
                      'error',
                      'Error'
                  ];
        this.appendToRoot(
            el(
                'div',
                { className },
                this.createHeader(icon, label),
                document.createTextNode(entry.text)
            )
        );
    }

    private appendItem(entry: ChatAssistantEntry, item: ChatTurnItem): void {
        const turn = this.turns.get(entry);
        if (!turn) return;
        let main: HTMLElement;
        if (item.kind === 'text') {
            main = el('div', { className: 'assistant-round-text' });
        } else if (item.kind === 'notice') {
            main = el('div', {
                className: 'assistant-connection-dropped',
                text: item.text
            });
        } else if (item.kind === 'font-diff') {
            main = renderFontDiffSummaryCard({
                diff: item.diff,
                title: item.title,
                conflicts: item.conflicts,
                applied: item.applied,
                discarded: item.discarded,
                undone: item.undone,
                onInspect: item.onInspect,
                onApply: item.onApply,
                onDiscard: item.onDiscard,
                onUndo: item.onUndo
            });
        } else if (item.kind === 'font-preview') {
            main = renderFontPreviewCard({
                svg: item.svg,
                beforeSvg: item.beforeSvg,
                caption: item.caption,
                mode: item.mode,
                hasBeforeAfter: item.hasBeforeAfter
            });
        } else {
            const call = item.call;
            const infoBtn = createInfoButton('Show tool call details');
            attachChatPopup(infoBtn, () =>
                createToolCallDetailsElement(
                    this.session,
                    call.name,
                    call.args,
                    call.result ?? '(running)',
                    call.timeLabel ?? '',
                    call.previousContent
                )
            );
            main = el(
                'div',
                {
                    className: 'assistant-tool-call-line',
                    text: `Calling ${call.name}`
                },
                infoBtn
            );
        }
        turn.body.appendChild(main);
        this.items.set(item, { main, extra: null });
        if (
            item.kind === 'text' ||
            (item.kind === 'tool' && item.call.result !== null)
        ) {
            this.updateItem(entry, item);
        }
    }

    private updateItem(entry: ChatAssistantEntry, item: ChatTurnItem): void {
        const turn = this.turns.get(entry);
        const elements = this.items.get(item);
        if (!turn || !elements) return;
        if (item.kind === 'text') {
            elements.main.innerHTML = renderMarkdown(item.text);
            const metrics = formatUsageMetrics(item.usage);
            const servedLabel = item.served?.model
                ? `${item.served.model}${item.served.provider ? ` (${item.served.provider})` : ''}${item.served.fallback ? ' [fallback]' : ''}`
                : '';
            const combined = [servedLabel, metrics].filter(Boolean).join(' · ');
            if (combined && window.isDevelopment?.()) {
                if (!elements.extra) {
                    elements.extra = el('div', {
                        className: 'assistant-round-metrics',
                        text: combined
                    });
                    elements.main.insertAdjacentElement(
                        'afterend',
                        elements.extra
                    );
                } else {
                    elements.extra.textContent = combined;
                }
            }
            return;
        }
        if (item.kind === 'font-diff') {
            const replacement = renderFontDiffSummaryCard({
                diff: item.diff,
                title: item.title,
                conflicts: item.conflicts,
                applied: item.applied,
                discarded: item.discarded,
                undone: item.undone,
                onInspect: item.onInspect,
                onApply: item.onApply,
                onDiscard: item.onDiscard,
                onUndo: item.onUndo
            });
            elements.main.replaceWith(replacement);
            elements.main = replacement;
            return;
        }
        if (item.kind !== 'tool') return;
        const call = item.call;
        const result = call.result;
        if (result === null) return;
        if (!turn.toolCalls.includes(call)) {
            turn.toolCalls.push(call);
            this.updateToolCallsButton(turn);
        }
        const edit = pythonEditTexts(
            call.name,
            call.args,
            call.previousContent
        );
        if (!elements.extra && edit && !result.startsWith('Error:')) {
            elements.extra = createInlinePythonEditDiffElement(result, edit);
            elements.main.insertAdjacentElement('afterend', elements.extra);
        }
    }

    private updateToolCallsButton(turn: TurnElements): void {
        if (!turn.toolCallsButton) {
            const button = createInfoButton(
                'Show tool calls',
                'assistant-message-info-btn'
            );
            turn.header.appendChild(button);
            attachChatPopup(
                button,
                () => createTurnToolCallsElement(turn.toolCalls),
                'bottom-end',
                440
            );
            turn.toolCallsButton = button;
        }
        turn.toolCallsButton.style.display =
            turn.toolCalls.length > 0 ? 'inline-flex' : 'none';
    }
}
