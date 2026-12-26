/**
 * Side-by-side, line-linked diff builder and renderer shared by the Font Diff
 * Panel's Font Info and OpenType Features tabs.
 */

import { escapeHtml } from '../escape-html';

export type SplitDiffRowKind =
    'context' | 'changed' | 'added' | 'removed' | 'omitted';

export interface SplitDiffRow {
    kind: SplitDiffRowKind;
    beforeLineNum: number | null;
    beforeText: string | null;
    afterLineNum: number | null;
    afterText: string | null;
    omittedCount?: number;
}

export interface SplitLineDiff {
    rows: SplitDiffRow[];
    addedLines: number;
    removedLines: number;
}

type RawOp =
    | { kind: 'equal'; beforeIdx: number; afterIdx: number }
    | { kind: 'remove'; beforeIdx: number }
    | { kind: 'add'; afterIdx: number };

const CONTEXT_LINES = 3;
const MIN_OMIT_RUN = 6;
const MAX_LCS_CELLS = 2_000_000;

function splitLines(text: string): string[] {
    if (!text) return [];
    const normalized = text.replace(/\r\n?/g, '\n');
    const lines = normalized.split('\n');
    // Drop a single trailing empty line caused by a final newline.
    if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }
    return lines;
}

/**
 * Compute line-level edit operations between `before` and `after`.
 * Trims common prefix/suffix first so large JSON arrays with one appended item
 * (like adding an axis) run in O(N) time and O(1) memory.
 */
function computeLineOps(
    before: readonly string[],
    after: readonly string[]
): RawOp[] {
    const m = before.length;
    const n = after.length;

    let prefix = 0;
    while (prefix < m && prefix < n && before[prefix] === after[prefix]) {
        prefix += 1;
    }

    let suffix = 0;
    while (
        suffix < m - prefix &&
        suffix < n - prefix &&
        before[m - 1 - suffix] === after[n - 1 - suffix]
    ) {
        suffix += 1;
    }

    const ops: RawOp[] = [];
    for (let i = 0; i < prefix; i += 1) {
        ops.push({ kind: 'equal', beforeIdx: i, afterIdx: i });
    }

    const midM = m - prefix - suffix;
    const midN = n - prefix - suffix;

    if (midM === 0) {
        for (let j = 0; j < midN; j += 1) {
            ops.push({ kind: 'add', afterIdx: prefix + j });
        }
    } else if (midN === 0) {
        for (let i = 0; i < midM; i += 1) {
            ops.push({ kind: 'remove', beforeIdx: prefix + i });
        }
    } else if ((midM + 1) * (midN + 1) <= MAX_LCS_CELLS) {
        // Exact LCS DP on the trimmed middle slice.
        const cols = midN + 1;
        const dp = new Uint32Array((midM + 1) * cols);
        for (let i = midM - 1; i >= 0; i -= 1) {
            const bLine = before[prefix + i];
            const rowOff = i * cols;
            const nextRowOff = (i + 1) * cols;
            for (let j = midN - 1; j >= 0; j -= 1) {
                if (bLine === after[prefix + j]) {
                    dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
                } else {
                    const down = dp[nextRowOff + j]!;
                    const right = dp[rowOff + j + 1]!;
                    dp[rowOff + j] = down >= right ? down : right;
                }
            }
        }
        let i = 0;
        let j = 0;
        while (i < midM && j < midN) {
            if (before[prefix + i] === after[prefix + j]) {
                ops.push({
                    kind: 'equal',
                    beforeIdx: prefix + i,
                    afterIdx: prefix + j
                });
                i += 1;
                j += 1;
            } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
                ops.push({ kind: 'remove', beforeIdx: prefix + i });
                i += 1;
            } else {
                ops.push({ kind: 'add', afterIdx: prefix + j });
                j += 1;
            }
        }
        while (i < midM) {
            ops.push({ kind: 'remove', beforeIdx: prefix + i });
            i += 1;
        }
        while (j < midN) {
            ops.push({ kind: 'add', afterIdx: prefix + j });
            j += 1;
        }
    } else {
        // Fallback for extremely large diffs: emit removed block then added block.
        for (let i = 0; i < midM; i += 1) {
            ops.push({ kind: 'remove', beforeIdx: prefix + i });
        }
        for (let j = 0; j < midN; j += 1) {
            ops.push({ kind: 'add', afterIdx: prefix + j });
        }
    }

    for (let k = 0; k < suffix; k += 1) {
        ops.push({
            kind: 'equal',
            beforeIdx: m - suffix + k,
            afterIdx: n - suffix + k
        });
    }

    return ops;
}

/**
 * Build aligned side-by-side diff rows between `beforeText` and `afterText`,
 * pairing adjacent removals and additions onto the same visual row and
 * collapsing long runs of unchanged context lines.
 */
export function buildSideBySideLineDiff(
    beforeText: string,
    afterText: string,
    options?: { collapseContext?: boolean }
): SplitLineDiff {
    const before = splitLines(beforeText);
    const after = splitLines(afterText);
    const ops = computeLineOps(before, after);

    const expanded: SplitDiffRow[] = [];
    let addedLines = 0;
    let removedLines = 0;

    let idx = 0;
    while (idx < ops.length) {
        const op = ops[idx]!;
        if (op.kind === 'equal') {
            expanded.push({
                kind: 'context',
                beforeLineNum: op.beforeIdx + 1,
                beforeText: before[op.beforeIdx] ?? '',
                afterLineNum: op.afterIdx + 1,
                afterText: after[op.afterIdx] ?? ''
            });
            idx += 1;
            continue;
        }

        // Collect contiguous run of removes and adds and pair them row-by-row.
        const removes: number[] = [];
        const adds: number[] = [];
        while (idx < ops.length && ops[idx]!.kind !== 'equal') {
            const cur = ops[idx]!;
            if (cur.kind === 'remove') {
                removes.push(cur.beforeIdx);
                removedLines += 1;
            } else if (cur.kind === 'add') {
                adds.push(cur.afterIdx);
                addedLines += 1;
            }
            idx += 1;
        }

        const pairCount = Math.max(removes.length, adds.length);
        for (let k = 0; k < pairCount; k += 1) {
            const bIdx = k < removes.length ? removes[k]! : null;
            const aIdx = k < adds.length ? adds[k]! : null;
            if (bIdx !== null && aIdx !== null) {
                expanded.push({
                    kind: 'changed',
                    beforeLineNum: bIdx + 1,
                    beforeText: before[bIdx] ?? '',
                    afterLineNum: aIdx + 1,
                    afterText: after[aIdx] ?? ''
                });
            } else if (bIdx !== null) {
                expanded.push({
                    kind: 'removed',
                    beforeLineNum: bIdx + 1,
                    beforeText: before[bIdx] ?? '',
                    afterLineNum: null,
                    afterText: null
                });
            } else if (aIdx !== null) {
                expanded.push({
                    kind: 'added',
                    beforeLineNum: null,
                    beforeText: null,
                    afterLineNum: aIdx + 1,
                    afterText: after[aIdx] ?? ''
                });
            }
        }
    }

    if (options?.collapseContext === false) {
        return { rows: expanded, addedLines, removedLines };
    }

    // Collapse long stretches of unchanged context rows.
    const collapsed: SplitDiffRow[] = [];
    let i = 0;
    while (i < expanded.length) {
        if (expanded[i]!.kind !== 'context') {
            collapsed.push(expanded[i]!);
            i += 1;
            continue;
        }
        let j = i;
        while (j < expanded.length && expanded[j]!.kind === 'context') {
            j += 1;
        }
        const runLen = j - i;
        const atStart = i === 0;
        const atEnd = j === expanded.length;
        const keepLeading = atStart ? 0 : CONTEXT_LINES;
        const keepTrailing = atEnd ? 0 : CONTEXT_LINES;
        const omitCount = runLen - keepLeading - keepTrailing;

        if (omitCount >= MIN_OMIT_RUN) {
            for (let k = 0; k < keepLeading; k += 1) {
                collapsed.push(expanded[i + k]!);
            }
            collapsed.push({
                kind: 'omitted',
                beforeLineNum: null,
                beforeText: null,
                afterLineNum: null,
                afterText: null,
                omittedCount: omitCount
            });
            for (let k = runLen - keepTrailing; k < runLen; k += 1) {
                collapsed.push(expanded[i + k]!);
            }
        } else {
            for (let k = i; k < j; k += 1) {
                collapsed.push(expanded[k]!);
            }
        }
        i = j;
    }

    return { rows: collapsed, addedLines, removedLines };
}

export function formatDiffValueForLines(value: unknown): string {
    if (value === undefined) return '';
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

export function renderSplitDiffHtml(
    diff: SplitLineDiff,
    options?: {
        beforeLabel?: string;
        afterLabel?: string;
        compact?: boolean;
    }
): string {
    const beforeLabel = options?.beforeLabel ?? 'Before';
    const afterLabel = options?.afterLabel ?? 'After';
    const compactCls = options?.compact ? ' is-compact' : '';

    if (diff.rows.length === 0) {
        return '<div class="font-diff-empty">No line changes.</div>';
    }

    const beforeRowsHtml: string[] = [];
    const afterRowsHtml: string[] = [];

    for (const row of diff.rows) {
        if (row.kind === 'omitted') {
            const label = `⋯ ${row.omittedCount ?? 0} unchanged lines ⋯`;
            beforeRowsHtml.push(
                `<div class="font-diff-split-row is-omitted"><span class="font-diff-split-ln"></span><span class="font-diff-split-sign"></span><span class="font-diff-split-code">${escapeHtml(label)}</span></div>`
            );
            afterRowsHtml.push(
                `<div class="font-diff-split-row is-omitted"><span class="font-diff-split-ln"></span><span class="font-diff-split-sign"></span><span class="font-diff-split-code">${escapeHtml(label)}</span></div>`
            );
            continue;
        }

        const beforeCls =
            row.kind === 'removed' || row.kind === 'changed'
                ? 'is-removed'
                : row.beforeText === null
                  ? 'is-empty'
                  : 'is-context';
        const beforeSign =
            row.kind === 'removed' || row.kind === 'changed' ? '−' : ' ';
        const beforeLn =
            row.beforeLineNum !== null ? String(row.beforeLineNum) : '';
        const beforeCode =
            row.beforeText !== null ? escapeHtml(row.beforeText) : ' ';

        const afterCls =
            row.kind === 'added' || row.kind === 'changed'
                ? 'is-added'
                : row.afterText === null
                  ? 'is-empty'
                  : 'is-context';
        const afterSign =
            row.kind === 'added' || row.kind === 'changed' ? '+' : ' ';
        const afterLn =
            row.afterLineNum !== null ? String(row.afterLineNum) : '';
        const afterCode =
            row.afterText !== null ? escapeHtml(row.afterText) : ' ';

        beforeRowsHtml.push(
            `<div class="font-diff-split-row ${beforeCls}"><span class="font-diff-split-ln">${beforeLn}</span><span class="font-diff-split-sign">${beforeSign}</span><span class="font-diff-split-code">${beforeCode}</span></div>`
        );
        afterRowsHtml.push(
            `<div class="font-diff-split-row ${afterCls}"><span class="font-diff-split-ln">${afterLn}</span><span class="font-diff-split-sign">${afterSign}</span><span class="font-diff-split-code">${afterCode}</span></div>`
        );
    }

    return `
        <div class="font-diff-split${compactCls}" data-split-diff="true">
            <div class="font-diff-split-headers">
                <div class="font-diff-split-col-hdr">${escapeHtml(beforeLabel)}</div>
                <div class="font-diff-split-col-hdr">${escapeHtml(afterLabel)}</div>
            </div>
            <div class="font-diff-split-scroll-y">
                <div class="font-diff-split-grid">
                    <div class="font-diff-split-pane font-diff-split-pane-before" data-split-pane="before">
                        <div class="font-diff-split-lines">${beforeRowsHtml.join('')}</div>
                    </div>
                    <div class="font-diff-split-pane font-diff-split-pane-after" data-split-pane="after">
                        <div class="font-diff-split-lines">${afterRowsHtml.join('')}</div>
                    </div>
                </div>
            </div>
        </div>
    `;
}

/**
 * Format OpenType feature/class code before diffing so glyph classes have one
 * member per line instead of unreadable single-line lists.
 */
export function formatOpenTypeCodeForDiff(
    section: string,
    code: string
): string {
    if (!code) return '';
    const normalized = code.replace(/\r\n?/g, '\n');

    // Expand `@className = [ ... ];` blocks (single- or multi-line) into one member per line.
    const expandBracketedClassDefs = (src: string): string =>
        src.replace(
            /^([ \t]*@[A-Za-z0-9_.-]+[ \t]*=[ \t]*)\[([\s\S]*?)\]([ \t]*;)/gm,
            (_match, prefix: string, body: string, suffix: string) => {
                const indentMatch = /^[ \t]*/.exec(prefix);
                const baseIndent = indentMatch ? indentMatch[0] : '';
                const itemIndent = `${baseIndent}    `;
                const members: string[] = [];
                for (const rawLine of body.split('\n')) {
                    const commentIdx = rawLine.indexOf('#');
                    const codePart =
                        commentIdx >= 0
                            ? rawLine.slice(0, commentIdx)
                            : rawLine;
                    const commentPart =
                        commentIdx >= 0 ? rawLine.slice(commentIdx).trim() : '';
                    const tokens = codePart.trim().split(/\s+/).filter(Boolean);
                    for (const tok of tokens) {
                        members.push(`${itemIndent}${tok}`);
                    }
                    if (commentPart) {
                        members.push(`${itemIndent}${commentPart}`);
                    }
                }
                if (members.length <= 1) {
                    return `${prefix}[${members.map((m) => m.trim()).join('')}]${suffix}`;
                }
                return `${prefix}[\n${members.join('\n')}\n${baseIndent}]${suffix}`;
            }
        );

    if (section.toLowerCase() === 'classes') {
        // Babelfont `features.classes[name]` stores a bare whitespace-separated
        // glyph list (or occasionally a `@name = [ ... ];` snippet).
        if (/^[ \t]*@[A-Za-z0-9_.-]+[ \t]*=[ \t]*\[/.test(normalized)) {
            return expandBracketedClassDefs(normalized);
        }
        const outLines: string[] = [];
        for (const rawLine of normalized.split('\n')) {
            const commentIdx = rawLine.indexOf('#');
            const codePart =
                commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine;
            const commentPart =
                commentIdx >= 0 ? rawLine.slice(commentIdx).trim() : '';
            const tokens = codePart.trim().split(/\s+/).filter(Boolean);
            for (const tok of tokens) {
                outLines.push(tok);
            }
            if (commentPart) {
                outLines.push(commentPart);
            }
        }
        return outLines.join('\n');
    }

    return expandBracketedClassDefs(normalized);
}

/**
 * Synchronize horizontal scrolling between paired Before/After panes inside
 * every `.font-diff-split` element under `root`. Vertical scrolling is handled
 * natively by the single shared `.font-diff-split-scroll-y` container so both
 * panes move in exact unison at native frame rate with zero JS scroll lag.
 */
export function wireSplitDiffScrollSync(root: ParentNode): void {
    root.querySelectorAll<HTMLElement>('[data-split-diff="true"]').forEach(
        (container) => {
            const beforePane = container.querySelector<HTMLElement>(
                '[data-split-pane="before"]'
            );
            const afterPane = container.querySelector<HTMLElement>(
                '[data-split-pane="after"]'
            );
            if (!beforePane || !afterPane) return;
            let syncing = false;
            const syncX = (source: HTMLElement, target: HTMLElement) => {
                if (syncing || target.scrollLeft === source.scrollLeft) return;
                syncing = true;
                target.scrollLeft = source.scrollLeft;
                syncing = false;
            };
            beforePane.addEventListener(
                'scroll',
                () => syncX(beforePane, afterPane),
                { passive: true }
            );
            afterPane.addEventListener(
                'scroll',
                () => syncX(afterPane, beforePane),
                { passive: true }
            );
        }
    );
}
