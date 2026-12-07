import { getHarfBuzzRawModule } from './font-compilation';
import { Logger } from './logger';
import { escapeHtml } from './ui/escape-html';
import {
    evaluateLiveShardMemory,
    type LiveShardMemoryReport
} from './filesystem-plugins/cloud-shard-limits';

const console = new Logger('MemoryMonitor');

export type MemoryMethod = 'exact' | 'encoded' | 'est.';

export type MemoryRow = {
    id: string;
    label: string;
    bytes: number;
    method: MemoryMethod;
    inSum: boolean;
    note?: string;
};

export type MemoryDomainId = 'main-js' | 'worker-js' | 'worker-wasm';

export type MemoryDomain = {
    id: MemoryDomainId;
    label: string;
    usedBytes: number | null;
    usedLabel: string;
    rows: MemoryRow[];
    error?: string;
};

export type MemoryBreakdown = {
    domains: MemoryDomain[];
    otherRows: MemoryRow[];
    domRows: MemoryRow[];
    accountedBytes: number;
    browserUsedBytes: number | null;
    browserLimitBytes: number | null;
};

export type BrowserHeapSnapshot = {
    usedBytes: number | null;
    limitBytes: number | null;
};

export function liveShardMemoryFromEngine(
    bridge = typeof window !== 'undefined' ? window.patchSyncEngine : null
): LiveShardMemoryReport | null {
    const snapshot = bridge?.getMemoryInspectionSnapshot?.();
    if (!snapshot) {
        return null;
    }
    return evaluateLiveShardMemory({
        decodedStructs: snapshot.decodedStructs
    });
}
function liveMemoryNote(bridgeSnapshot: { decodedStructs?: number }): string {
    const report = evaluateLiveShardMemory({
        decodedStructs: bridgeSnapshot.decodedStructs
    });
    const structs =
        typeof bridgeSnapshot.decodedStructs === 'number'
            ? `${bridgeSnapshot.decodedStructs} structs`
            : 'live CRDT';
    return report.status === 'warning'
        ? `${structs} · shard memory warning (gc:false; rebaseline keeps unsent)`
        : structs;
}

export function estimateJsValueBytes(
    value: unknown,
    seen: WeakSet<object> = new WeakSet()
): number {
    if (value === null || value === undefined) {
        return 8;
    }
    const valueType = typeof value;
    if (valueType === 'string') {
        return 24 + (value as string).length * 2;
    }
    if (valueType === 'number' || valueType === 'boolean') {
        return 8;
    }
    if (valueType === 'bigint') {
        return 16;
    }
    if (valueType !== 'object') {
        return 8;
    }

    const objectValue = value as object;
    if (seen.has(objectValue)) {
        return 0;
    }
    seen.add(objectValue);

    if (ArrayBuffer.isView(objectValue)) {
        return (objectValue as ArrayBufferView).byteLength + 32;
    }
    if (objectValue instanceof ArrayBuffer) {
        return objectValue.byteLength + 32;
    }
    if (objectValue instanceof Map) {
        let bytes = 56;
        for (const [key, entry] of objectValue) {
            bytes += estimateJsValueBytes(key, seen);
            bytes += estimateJsValueBytes(entry, seen);
        }
        return bytes;
    }
    if (objectValue instanceof Set) {
        let bytes = 56;
        for (const entry of objectValue) {
            bytes += estimateJsValueBytes(entry, seen);
        }
        return bytes;
    }
    if (Array.isArray(objectValue)) {
        let bytes = 48 + objectValue.length * 8;
        for (const item of objectValue) {
            bytes += estimateJsValueBytes(item, seen);
        }
        return bytes;
    }

    let bytes = 56;
    for (const key of Object.keys(objectValue)) {
        bytes += 24 + key.length * 2;
        bytes += estimateJsValueBytes(
            (objectValue as Record<string, unknown>)[key],
            seen
        );
    }
    return bytes;
}

export function jsStringHeapBytes(value: string | null | undefined): number {
    return value ? 24 + value.length * 2 : 0;
}

export function formatMemoryBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return '0 B';
    }
    if (bytes >= 1048576) {
        return `${(bytes / 1048576).toFixed(2)} MB`;
    }
    if (bytes >= 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${Math.round(bytes)} B`;
}

function makeRow(
    id: string,
    label: string,
    bytes: number,
    method: MemoryMethod,
    inSum: boolean,
    note?: string
): MemoryRow {
    return note === undefined
        ? { id, label, bytes, method, inSum }
        : { id, label, bytes, method, inSum, note };
}

function sumInSum(rows: MemoryRow[]): number {
    return rows.reduce((sum, row) => (row.inSum ? sum + row.bytes : sum), 0);
}

export function domainMeasuredBytes(domain: MemoryDomain): number {
    return sumInSum(domain.rows);
}

function isV8Domain(domain: MemoryDomain): boolean {
    return domain.id === 'main-js' || domain.id === 'worker-js';
}

function sumV8Domains(domains: MemoryDomain[]): number {
    return domains.reduce(
        (sum, domain) =>
            isV8Domain(domain) ? sum + domainMeasuredBytes(domain) : sum,
        0
    );
}

export function breakdownMeasuredBytes(breakdown: MemoryBreakdown): number {
    return sumV8Domains(breakdown.domains);
}

export function breakdownUsedBytes(breakdown: MemoryBreakdown): number | null {
    return breakdown.browserUsedBytes;
}

export function breakdownCoveragePercent(
    breakdown: MemoryBreakdown
): number | null {
    const usedBytes = breakdownUsedBytes(breakdown);
    if (usedBytes == null || usedBytes <= 0) {
        return null;
    }
    return (breakdownMeasuredBytes(breakdown) / usedBytes) * 100;
}

export function readBrowserHeapSnapshot(): BrowserHeapSnapshot {
    const perfWithMemory = performance as Performance & {
        memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number };
    };
    const usedBytes =
        typeof perfWithMemory.memory?.usedJSHeapSize === 'number'
            ? perfWithMemory.memory.usedJSHeapSize
            : null;
    const limitBytes =
        typeof perfWithMemory.memory?.jsHeapSizeLimit === 'number'
            ? perfWithMemory.memory.jsHeapSizeLimit
            : null;
    return { usedBytes, limitBytes };
}

function getLinearMemoryBytes(value: unknown): number {
    if (!value || typeof value !== 'object') return 0;
    const record = value as Record<string, unknown>;
    const heap = record.HEAP8 ?? record.HEAPU8;
    if (heap && typeof heap === 'object' && 'buffer' in heap) {
        return (heap as { buffer?: ArrayBuffer }).buffer?.byteLength ?? 0;
    }
    if (record.memory instanceof WebAssembly.Memory) {
        return record.memory.buffer.byteLength;
    }
    const nestedModule = record._module ?? record.asm;
    return nestedModule && nestedModule !== value
        ? getLinearMemoryBytes(nestedModule)
        : 0;
}

function estimateYjsStoreBytes(store: unknown): number {
    if (!store || typeof store !== 'object') {
        return 0;
    }
    const clients = (store as { clients?: unknown }).clients;
    if (!(clients instanceof Map)) {
        return 0;
    }
    const seenItems = new WeakSet<object>();
    let bytes = 56;
    for (const structs of clients.values()) {
        if (!Array.isArray(structs)) {
            continue;
        }
        bytes += 48 + structs.length * 8;
        for (const item of structs) {
            if (!item || typeof item !== 'object' || seenItems.has(item)) {
                continue;
            }
            seenItems.add(item);
            bytes += 96;
            const content = (item as { content?: Record<string, unknown> })
                .content;
            if (!content || typeof content !== 'object') {
                continue;
            }
            if (typeof content.str === 'string') {
                bytes += jsStringHeapBytes(content.str);
            } else if (Array.isArray(content.arr)) {
                bytes += estimateJsValueBytes(content.arr);
            } else if (content.content) {
                bytes += estimateJsValueBytes(content.content);
            }
        }
    }
    return bytes;
}

function collectMainJsDomain(): MemoryDomain {
    const fontSnapshot = window.fontManager?.getMemoryInspectionSnapshot?.();
    const bridgeSnapshot =
        window.patchSyncEngine?.getMemoryInspectionSnapshot?.();
    const rows: MemoryRow[] = [];

    if (fontSnapshot) {
        for (const font of fontSnapshot.fonts) {
            rows.push(
                makeRow(
                    `babelfont-json:${font.id}`,
                    `babelfont JSON string (${font.name})`,
                    jsStringHeapBytes(font.babelfontJson),
                    'exact',
                    true,
                    'UTF-16 string copy'
                ),
                makeRow(
                    `font-json:${font.id}`,
                    `Font JSON graph (${font.name})`,
                    estimateJsValueBytes(font.babelfontData),
                    'est.',
                    true,
                    'shared with the Yjs bridge'
                )
            );
        }

        rows.push(
            makeRow(
                'editing-font',
                'Compiled editing TTF',
                fontSnapshot.editingFontBytes,
                'exact',
                true,
                fontSnapshot.editingFontBytes === 0
                    ? 'empty'
                    : 'may be external to V8 heap'
            ),
            makeRow(
                'glyph-order-cache',
                'Glyph order cache',
                estimateJsValueBytes(fontSnapshot.glyphOrderCache),
                'est.',
                true
            )
        );
    }

    if (bridgeSnapshot) {
        if (!fontSnapshot) {
            rows.push(
                makeRow(
                    'bridge-font-json',
                    'Bridge font JSON graph',
                    estimateJsValueBytes(bridgeSnapshot.fontJson),
                    'est.',
                    true
                )
            );
        }
        rows.push(
            makeRow(
                'ydoc',
                'Y.Doc store',
                estimateYjsStoreBytes(bridgeSnapshot.yDocStore),
                'est.',
                true,
                liveMemoryNote(bridgeSnapshot)
            ),
            makeRow(
                'change-log',
                'Change log',
                estimateJsValueBytes(bridgeSnapshot.changeLog),
                'est.',
                true,
                `${bridgeSnapshot.changeLog.length} entries`
            ),
            makeRow(
                'collaboration-log',
                'Collaboration log',
                estimateJsValueBytes(bridgeSnapshot.collaborationLog),
                'est.',
                true,
                `${bridgeSnapshot.collaborationLog.length} messages`
            )
        );
    }

    const assistant = window.aiAssistant;
    if (assistant) {
        rows.push(
            makeRow(
                'assistant-conversation',
                'Assistant conversation',
                estimateJsValueBytes(assistant.messages) +
                    estimateJsValueBytes(assistant.conversationMessages),
                'est.',
                true,
                `${assistant.messages.length} visible / ${assistant.conversationMessages.length} model messages`
            )
        );
    }

    const outlineCache =
        window.glyphCanvas?.textRunEditor?.explicitGlyphOutlineCache;
    if (outlineCache) {
        rows.push(
            makeRow(
                'explicit-outline-cache',
                'Text-run outline cache',
                estimateJsValueBytes(outlineCache),
                'est.',
                true,
                `${outlineCache.size} cached outlines`
            )
        );
    }

    const overviewSnapshot =
        window.glyphOverviewInstance?.getMemoryInspectionSnapshot?.();
    if (overviewSnapshot) {
        const cachedOutlines = overviewSnapshot.cachedOutlines ?? [];
        const outlineSeen = new WeakSet<object>();
        const cachedOutlineBytes = cachedOutlines.reduce(
            (sum: number, value: unknown) =>
                sum + estimateJsValueBytes(value, outlineSeen),
            0
        );
        rows.push(
            makeRow(
                'overview-tile-outlines',
                'Glyph overview outline JSON',
                cachedOutlineBytes,
                'est.',
                true,
                `${cachedOutlines.length} tiles · kept for resize`
            )
        );
    }

    const pythonSnapshot =
        window.pythonExecutionHistoryContext?.beforeFontDataJson;
    rows.push(
        makeRow(
            'python-before-snapshot',
            'Python before-snapshot',
            jsStringHeapBytes(pythonSnapshot),
            'exact',
            true,
            pythonSnapshot ? 'live during script commit' : 'empty'
        )
    );

    if (rows.length === 0) {
        rows.push(
            makeRow(
                'main-empty',
                'No open font',
                0,
                'exact',
                false,
                'open a font to measure caches'
            )
        );
    }

    return {
        id: 'main-js',
        label: 'Main JS',
        usedBytes: readBrowserHeapSnapshot().usedBytes,
        usedLabel: 'Used heap',
        rows
    };
}

function mapWorkerStats(stats: {
    workerUsedBytes: number | null;
    cachedBabelfontJsonChars: number;
    rust: {
        linearMemoryBytes: number;
        items: MemoryRow[];
    } | null;
    error?: string;
}): MemoryDomain[] {
    const workerJs: MemoryDomain = {
        id: 'worker-js',
        label: 'Worker JS',
        usedBytes: stats.workerUsedBytes,
        usedLabel: 'Used heap',
        rows: [
            makeRow(
                'worker-cached-json',
                'cachedBabelfontJson',
                stats.cachedBabelfontJsonChars > 0
                    ? 24 + stats.cachedBabelfontJsonChars * 2
                    : 0,
                'exact',
                true,
                stats.cachedBabelfontJsonChars === 0
                    ? 'empty on incremental path'
                    : 'legacy full-JSON cache'
            )
        ]
    };

    const rustItems = (stats.rust?.items ?? []).map((item) => ({ ...item }));
    const workerWasm: MemoryDomain = {
        id: 'worker-wasm',
        label: 'Worker WASM / Rust',
        usedBytes: stats.rust?.linearMemoryBytes ?? null,
        usedLabel: 'Linear memory',
        rows:
            rustItems.length > 0
                ? rustItems
                : [
                      makeRow(
                          'wasm-unavailable',
                          'Rust caches',
                          0,
                          'est.',
                          false,
                          stats.error || 'worker WASM not initialized'
                      )
                  ],
        error: stats.error
    };

    return [workerJs, workerWasm];
}

function collectDomRows(): MemoryRow[] {
    const overviewSnapshot =
        window.glyphOverviewInstance?.getMemoryInspectionSnapshot?.();
    return [
        overviewSnapshot
            ? makeRow(
                  'overview-tiles',
                  'Glyph overview tiles',
                  overviewSnapshot.canvasBytes,
                  'exact',
                  true,
                  `${overviewSnapshot.paintedCount} painted of ${overviewSnapshot.tileCount} · width × height × 4`
              )
            : makeRow(
                  'overview-tiles',
                  'Glyph overview tiles',
                  0,
                  'exact',
                  true,
                  'no overview'
              )
    ];
}

function finishBreakdown(
    domains: MemoryDomain[],
    otherRows: MemoryRow[],
    heap: BrowserHeapSnapshot,
    domRows: MemoryRow[] = collectDomRows()
): MemoryBreakdown {
    return {
        domains,
        otherRows,
        domRows,
        accountedBytes: sumV8Domains(domains),
        browserUsedBytes: heap.usedBytes,
        browserLimitBytes: heap.limitBytes
    };
}

function collectOtherRows(): MemoryRow[] {
    const harfbuzzBytes = getLinearMemoryBytes(getHarfBuzzRawModule());
    return [
        makeRow(
            'pyodide',
            'Pyodide linear memory',
            getLinearMemoryBytes(window.pyodide),
            'exact',
            false,
            'not part of Used JS heap'
        ),
        makeRow(
            'harfbuzz',
            'HarfBuzz linear memory',
            harfbuzzBytes,
            'exact',
            false,
            harfbuzzBytes === 0
                ? 'not initialized or not exposed'
                : 'main-thread shaping WASM'
        )
    ];
}

function makePlaceholderWorkerDomains(
    suffix: string,
    note: string,
    error?: string
): MemoryDomain[] {
    const errorField = error !== undefined ? { error } : {};
    return [
        {
            id: 'worker-js',
            label: 'Worker JS',
            usedBytes: null,
            usedLabel: 'Used heap',
            rows: [
                makeRow(
                    `worker-js-${suffix}`,
                    'Worker JS caches',
                    0,
                    'exact',
                    false,
                    note
                )
            ],
            ...errorField
        },
        {
            id: 'worker-wasm',
            label: 'Worker WASM / Rust',
            usedBytes: null,
            usedLabel: 'Linear memory',
            rows: [
                makeRow(
                    `worker-wasm-${suffix}`,
                    'Rust caches',
                    0,
                    'est.',
                    false,
                    note
                )
            ],
            ...errorField
        }
    ];
}

const unavailableWorkerDomains: MemoryDomain[] = makePlaceholderWorkerDomains(
    'unavailable',
    'compilation worker not ready'
);

export type WorkerMemoryStatsState =
    | { kind: 'unavailable'; domains: MemoryDomain[] }
    | {
          kind: 'loading';
          domains: MemoryDomain[];
          promise: Promise<MemoryDomain[]>;
      }
    | { kind: 'ready'; domains: MemoryDomain[] }
    | { kind: 'error'; domains: MemoryDomain[]; error: string };

let workerMemoryStatsState: WorkerMemoryStatsState = {
    kind: 'unavailable',
    domains: unavailableWorkerDomains
};

export function getWorkerMemoryStatsState(): Readonly<WorkerMemoryStatsState> {
    return workerMemoryStatsState;
}

export function resetWorkerMemoryStatsState(): void {
    workerMemoryStatsState = {
        kind: 'unavailable',
        domains: unavailableWorkerDomains
    };
}

export function collectLocalMemoryBreakdown(
    heap: BrowserHeapSnapshot = readBrowserHeapSnapshot()
): MemoryBreakdown {
    return finishBreakdown(
        [collectMainJsDomain(), ...workerMemoryStatsState.domains],
        collectOtherRows(),
        heap
    );
}

export async function refreshWorkerMemoryDomains(): Promise<MemoryDomain[]> {
    if (workerMemoryStatsState.kind === 'loading') {
        return workerMemoryStatsState.promise;
    }
    const previousDomains = workerMemoryStatsState.domains;
    let run!: Promise<MemoryDomain[]>;
    run = (async () => {
        try {
            if (!window.fontCompilation?.getWorkerMemoryStats) {
                workerMemoryStatsState = {
                    kind: 'unavailable',
                    domains: unavailableWorkerDomains
                };
                return unavailableWorkerDomains;
            }
            const workerStats =
                await window.fontCompilation.getWorkerMemoryStats();
            const domains = mapWorkerStats(workerStats);
            const current = getWorkerMemoryStatsState();
            if (current.kind === 'loading' && current.promise === run) {
                workerMemoryStatsState = { kind: 'ready', domains };
            }
            return domains;
        } catch (error) {
            console.warn('Failed to read worker memory stats:', error);
            const message = String(error);
            const domains = makePlaceholderWorkerDomains(
                'error',
                message,
                message
            );
            const current = getWorkerMemoryStatsState();
            if (current.kind === 'loading' && current.promise === run) {
                workerMemoryStatsState = {
                    kind: 'error',
                    domains,
                    error: message
                };
            }
            return domains;
        }
    })();
    workerMemoryStatsState = {
        kind: 'loading',
        domains: previousDomains,
        promise: run
    };
    return run;
}

function renderSizeCell(bytes: number): string {
    return `<td class="memory-breakdown-num" title="${escapeHtml(
        `${Math.round(bytes)} B`
    )}">${escapeHtml(formatMemoryBytes(bytes))}</td>`;
}

function renderRow(row: MemoryRow): string {
    return `
                <tr>
                    <td>${escapeHtml(row.label)}</td>
                    ${renderSizeCell(row.bytes)}
                    <td>${escapeHtml(row.method)}</td>
                    <td class="memory-breakdown-note">${escapeHtml(
                        row.note || ''
                    )}</td>
                </tr>`;
}

function renderSectionRows(label: string, rows: MemoryRow[]): string {
    if (rows.length === 0) {
        return '';
    }
    return `
                <tr class="memory-breakdown-section">
                    <th colspan="4">${escapeHtml(label)}</th>
                </tr>
                ${rows.map(renderRow).join('')}`;
}

function renderMemoryTable(
    title: string,
    body: string,
    footer: string
): string {
    return `
        <section class="memory-breakdown-block">
            <h4>${escapeHtml(title)}</h4>
            <table class="memory-breakdown-table">
                <thead>
                    <tr>
                        <th>Item</th>
                        <th>Size</th>
                        <th>Method</th>
                        <th>Notes</th>
                    </tr>
                </thead>
                <tbody>${body}</tbody>
                <tfoot>${footer}</tfoot>
            </table>
        </section>`;
}

function renderFooterRow(
    label: string,
    sizeCellHtml: string,
    note: string
): string {
    return `<tr><td>${escapeHtml(label)}</td>${sizeCellHtml}<td></td><td class="memory-breakdown-note">${escapeHtml(note)}</td></tr>`;
}

export function renderMemoryBreakdown(breakdown: MemoryBreakdown): string {
    const measured = breakdownMeasuredBytes(breakdown);
    const usedBytes = breakdownUsedBytes(breakdown);
    const coverage = breakdownCoveragePercent(breakdown);
    const coverageText =
        coverage == null ? 'n/a' : `${Math.min(coverage, 999).toFixed(0)}%`;

    const v8Domains = breakdown.domains.filter(isV8Domain);
    const wasmDomains = breakdown.domains.filter((d) => !isV8Domain(d));
    const v8Body = v8Domains
        .map((domain) => renderSectionRows(domain.label, domain.rows))
        .join('');
    const wasmBody = [
        ...wasmDomains.map((domain) =>
            renderSectionRows(domain.label, domain.rows)
        ),
        renderSectionRows('Other (not in Used)', breakdown.otherRows)
    ].join('');
    const domBody = renderSectionRows('Overview', breakdown.domRows);

    const browserUsedNote =
        usedBytes == null
            ? 'not available in this browser'
            : breakdown.browserLimitBytes == null
              ? 'same as Preferences Used'
              : `${formatMemoryBytes(usedBytes)} used of ${formatMemoryBytes(breakdown.browserLimitBytes)}`;
    const v8Footer = [
        renderFooterRow(
            'Accounted in table',
            renderSizeCell(measured),
            'V8 cache rows only'
        ),
        renderFooterRow(
            'Browser used',
            usedBytes == null
                ? '<td class="memory-breakdown-num">n/a</td>'
                : renderSizeCell(usedBytes),
            browserUsedNote
        ),
        renderFooterRow(
            'Table / browser used',
            `<td class="memory-breakdown-num">${escapeHtml(coverageText)}</td>`,
            'Worker JS is a separate V8 isolate'
        )
    ].join('');

    const wasmBytes =
        wasmDomains.reduce((sum, d) => sum + domainMeasuredBytes(d), 0) +
        breakdown.otherRows.reduce((sum, r) => sum + r.bytes, 0);
    const wasmFooter = renderFooterRow(
        'WASM / other',
        renderSizeCell(wasmBytes),
        'not part of the V8 heap'
    );
    const domFooter = renderFooterRow(
        'DOM / renderer',
        renderSizeCell(sumInSum(breakdown.domRows)),
        'canvas backing stores, not V8'
    );

    return [
        renderMemoryTable('V8 heap', v8Body, v8Footer),
        renderMemoryTable('WASM', wasmBody, wasmFooter),
        renderMemoryTable('DOM', domBody, domFooter)
    ].join('');
}
