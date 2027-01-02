/**
 * TypeScript controller for the persistent `counterpunch-py` fuzz peer
 * (`cloud-collab-py-peer.py`).
 *
 * Mints a real owner Personal API Token via `POST /api/auth/tokens`, keeps one
 * live `Font.open_cloud(..., read_only=False)` session open for the entire fuzz
 * run, provides strict model-snapshot parity verification against browser
 * `FuzzSnapshot`s, executes bidirectional Python mutations, and revokes the
 * token cleanly on `close()`.
 */
import { type APIRequestContext } from '@playwright/test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import type { FuzzSnapshot } from './cloud-collab-fuzz';
import {
    LOCAL_WEBSITE_ORIGIN,
    cloudCollabOperatorBrowserHeaders,
    type CloudCollabUserSession
} from './cloud-collab-session';

export type PyShapedGlyph = {
    glyph_id: number;
    glyph_name: string;
    cluster: number;
    x_advance: number;
    y_advance: number;
    x_offset: number;
    y_offset: number;
};

export type PyPeerLayerPropsTuple = [
    string,
    string | null,
    Record<string, number> | null,
    string | null
];

export type PyPeerGlyphProps = {
    category: unknown;
    production_name: string | null;
    exported: boolean;
    layers: Record<string, PyPeerLayerPropsTuple>;
};

export type PyPeerSnapshot = {
    glyphs: Record<string, unknown>;
    props: Record<string, PyPeerGlyphProps | null>;
    catalog: Record<string, number[]>;
    axes?: Array<
        [
            string | null,
            number | null,
            number | null,
            number | null,
            boolean,
            Array<[number, number]> | null
        ]
    >;
    stations?: Array<{
        id: string | null;
        name: Record<string, string> | string | null;
        location: Record<string, number>;
    }>;
    instances?: Array<{
        name: Record<string, string> | string | null;
        location: Record<string, number>;
    }>;
    kerning: Record<string, Record<string, number>>;
    kerningRtl: Record<string, Record<string, number>>;
    groups: {
        first: Record<string, string[]>;
        second: Record<string, string[]>;
    };
    stationMetrics: Record<string, Record<string, number>>;
    names: Record<string, Record<string, string> | string>;
    formatSpecific: Record<string, unknown> | null;
    features: string | null;
    featureSet: {
        tags: string[];
        code: Record<string, string>;
        automatic: Record<string, boolean>;
        prefixes: Record<string, string>;
        classes: Record<string, string>;
    };
};

export type PyPeerEditKind =
    | 'outline_node'
    | 'anchor_cascade'
    | 'width_lsb_cascade'
    | 'kerning'
    | 'station_lifecycle'
    | 'catalog_add_delete'
    | 'station_metadata'
    | 'concurrent_anchor_only'
    | 'dirty_pull_then_push';

export type PyPeerEditResult = {
    ok: true;
    push: { pushed_shards: string[] };
    pushError?: string;
    detail: Record<string, unknown>;
};

export type PyPeerFaultRule = {
    method?: string;
    url_contains?: string;
    status?: number;
    network_error?: boolean | string;
    body?: string | Record<string, unknown>;
    headers?: Record<string, string>;
    only_stale_token?: boolean;
    remaining?: number;
    skip_first?: number;
};

export type PyPeerFaultReport = {
    ok: true;
    injected: Array<{
        method: string;
        url: string;
        status?: number | null;
        network_error?: boolean | string | null;
        clientTransactionId?: string | null;
        seq?: number | null;
    }>;
    postLiveTxnIds?: string[];
    postLiveSeqs?: number[];
    roomTokenRequests: number;
    /** How each of those requests ended, with its duration. */
    roomTokenOutcomes: string[];
    remainingRules: number;
};

export type PyPeerTraffic = {
    roomTokenRequests: number;
    getGlyphLiveRequests: number;
    packRequests: number;
    seedPackRequests: number;
};

export type PyPeerFreshVerifyResult = {
    ok: true;
    snapshot: PyPeerSnapshot;
    traffic?: PyPeerTraffic;
    sfnt: { valid: boolean; byteLength: number };
    shaped?: PyShapedGlyph[];
};

export type PyPeerSaveToCloudResult = {
    ok: true;
    assetId: string;
    shardCount: number;
    progressTickCount: number;
    traffic: PyPeerTraffic;
};

const EDITOR_ROOT = path.resolve(__dirname, '../../..');
const WORKSPACE_ROOT = path.resolve(EDITOR_ROOT, '..');
const PYTHON_WORKER_PATH = path.join(__dirname, 'cloud-collab-py-peer.py');
const COUNTERPUNCH_PY_SRC = path.join(EDITOR_ROOT, 'counterpunch-py', 'python');

function resolvePythonExecutable(): string {
    if (process.env.COUNTERPUNCH_PYTHON) {
        return process.env.COUNTERPUNCH_PYTHON;
    }
    const venvPython = path.join(
        WORKSPACE_ROOT,
        '..',
        '.venv',
        'bin',
        'python'
    );
    if (fs.existsSync(venvPython)) {
        return venvPython;
    }
    return 'python3';
}

function round3(value: unknown): unknown {
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            return value;
        }
        const r = Math.round(value * 1000) / 1000;
        return r === 0 ? 0 : r;
    }
    return value;
}

function canonicalize(value: unknown): unknown {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value === 'number') {
        return round3(value);
    }
    if (typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(canonicalize);
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        const v = (value as Record<string, unknown>)[key];
        if (v !== undefined) {
            out[key] = canonicalize(v);
        }
    }
    return out;
}

function normalizeMetricsMap(
    raw: Record<string, unknown> | null | undefined
): Record<string, number> {
    const out: Record<string, number> = {};
    if (!raw || typeof raw !== 'object') {
        return out;
    }
    for (const key of Object.keys(raw).sort()) {
        const v = raw[key];
        if (typeof v === 'number' && Number.isFinite(v)) {
            out[key] = round3(v) as number;
        }
    }
    return out;
}

function normalizeLocation(raw: unknown): Record<string, number> {
    const out: Record<string, number> = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return out;
    }
    for (const key of Object.keys(raw as Record<string, unknown>).sort()) {
        const v = (raw as Record<string, unknown>)[key];
        if (typeof v === 'number' && Number.isFinite(v)) {
            out[key] = round3(v) as number;
        }
    }
    return out;
}

function normalizeNameEntry(
    raw: unknown
): Record<string, string> | string | null {
    if (raw === undefined || raw === null) {
        return null;
    }
    if (typeof raw === 'string') {
        return raw;
    }
    if (typeof raw === 'object' && !Array.isArray(raw)) {
        const out: Record<string, string> = {};
        for (const [lang, text] of Object.entries(
            raw as Record<string, unknown>
        ).sort(([a], [b]) => a.localeCompare(b))) {
            if (text !== undefined && text !== null) {
                out[lang] = String(text);
            }
        }
        return Object.keys(out).length ? out : null;
    }
    return null;
}

function projectBrowserGlyphProps(raw: unknown): PyPeerGlyphProps | null {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const obj = raw as Record<string, unknown>;
    const rawLayers =
        obj.layers && typeof obj.layers === 'object'
            ? (obj.layers as Record<string, unknown>)
            : {};
    const layers: Record<string, PyPeerLayerPropsTuple> = {};
    for (const layerId of Object.keys(rawLayers).sort()) {
        const entry = rawLayers[layerId];
        if (Array.isArray(entry)) {
            layers[layerId] = entry.slice(0, 4) as PyPeerLayerPropsTuple;
        }
    }
    return {
        category: obj.category ?? null,
        production_name:
            typeof obj.production_name === 'string'
                ? obj.production_name
                : null,
        exported: obj.exported !== false,
        layers
    };
}

/**
 * Strictly compare a Python `PyPeerSnapshot` against a browser `FuzzSnapshot`.
 * Returns a list of concrete diff strings (empty when 100% identical).
 */
export function diffPySnapshotAgainstBrowser(
    browser: FuzzSnapshot,
    py: PyPeerSnapshot
): string[] {
    const diffs: string[] = [];
    const check = (key: string, expected: unknown, actual: unknown) => {
        const expJson = JSON.stringify(canonicalize(expected));
        const actJson = JSON.stringify(canonicalize(actual));
        if (expJson !== actJson) {
            let firstDiff = 0;
            const minLen = Math.min(expJson.length, actJson.length);
            while (
                firstDiff < minLen &&
                expJson[firstDiff] === actJson[firstDiff]
            ) {
                firstDiff++;
            }
            const start = Math.max(0, firstDiff - 120);
            const prefix = start > 0 ? `...[@${firstDiff}] ` : '';
            diffs.push(
                `${key}:\n  browser: ${prefix}${expJson.slice(start, start + 400)}\n  python:  ${prefix}${actJson.slice(start, start + 400)}`
            );
        }
    };

    // 1. Glyphs (exact glyph set, drawing widths, path nodes, components, anchors, guides)
    const glyphNames = Array.from(
        new Set([
            ...Object.keys(browser.glyphs ?? {}),
            ...Object.keys(py.glyphs ?? {})
        ])
    ).sort();
    for (const name of glyphNames) {
        const bGlyph = browser.glyphs?.[name] ?? null;
        const pGlyph = py.glyphs?.[name] ?? null;
        if (bGlyph === null || pGlyph === null) {
            if (bGlyph !== pGlyph) {
                check(`glyph:${name}`, bGlyph !== null, pGlyph !== null);
            }
            continue;
        }
        const bLayers = bGlyph as Record<string, unknown>;
        const pLayers = pGlyph as Record<string, unknown>;
        const layerIds = Array.from(
            new Set([...Object.keys(bLayers), ...Object.keys(pLayers)])
        ).sort();
        for (const layerId of layerIds) {
            check(
                `glyph:${name}/${layerId}`,
                bLayers[layerId],
                pLayers[layerId]
            );
        }
    }

    // 1b. Glyph & layer metadata props (CT-24, FH-17)
    const propNames = Array.from(
        new Set([
            ...Object.keys(browser.props ?? {}),
            ...Object.keys(py.props ?? {})
        ])
    ).sort();
    for (const name of propNames) {
        check(
            `props:${name}`,
            projectBrowserGlyphProps(browser.props?.[name]),
            py.props?.[name] ?? null
        );
    }

    // 2. Catalog codepoints
    const catalogNames = Array.from(
        new Set([
            ...Object.keys(browser.catalog ?? {}),
            ...Object.keys(py.catalog ?? {})
        ])
    ).sort();
    for (const name of catalogNames) {
        check(
            `catalog:${name}`,
            browser.catalog?.[name] ?? [],
            py.catalog?.[name] ?? []
        );
    }

    // 3. Kerning (LTR & RTL)
    const kernStations = Array.from(
        new Set([
            ...Object.keys(browser.kerning ?? {}),
            ...Object.keys(py.kerning ?? {})
        ])
    ).sort();
    for (const sid of kernStations) {
        check(
            `kerning:${sid}`,
            browser.kerning?.[sid] ?? {},
            py.kerning?.[sid] ?? {}
        );
    }
    const kernRtlStations = Array.from(
        new Set([
            ...Object.keys(browser.kerningRtl ?? {}),
            ...Object.keys(py.kerningRtl ?? {})
        ])
    ).sort();
    for (const sid of kernRtlStations) {
        check(
            `kerningRtl:${sid}`,
            browser.kerningRtl?.[sid] ?? {},
            py.kerningRtl?.[sid] ?? {}
        );
    }

    // 4. Kerning groups
    check('groups:first', browser.groups?.first ?? {}, py.groups?.first ?? {});
    check(
        'groups:second',
        browser.groups?.second ?? {},
        py.groups?.second ?? {}
    );

    // 5. Station metrics
    const browserStations = Array.isArray(browser.font?.stations)
        ? (browser.font.stations as Array<{
              id?: string;
              name?: unknown;
              location?: unknown;
              metrics?: Record<string, unknown>;
          }>)
        : [];
    const browserMetricsByStation: Record<string, Record<string, number>> = {};
    for (const st of browserStations) {
        if (st?.id) {
            browserMetricsByStation[st.id] = normalizeMetricsMap(st.metrics);
        }
    }
    const pyMetricsByStation: Record<string, Record<string, number>> = {};
    for (const [sid, m] of Object.entries(py.stationMetrics ?? {})) {
        pyMetricsByStation[sid] = normalizeMetricsMap(m);
    }
    const metricStations = Array.from(
        new Set([
            ...Object.keys(browserMetricsByStation),
            ...Object.keys(pyMetricsByStation)
        ])
    ).sort();
    for (const sid of metricStations) {
        check(
            `stationMetrics:${sid}`,
            browserMetricsByStation[sid] ?? {},
            pyMetricsByStation[sid] ?? {}
        );
    }

    // 5b. Font axes, stations (id, name, location), and instances (name, location) (FH-4)
    check('font:axes', browser.font?.axes ?? [], py.axes ?? []);
    const browserStationsProjected = browserStations.map((st) => ({
        id: st?.id ?? null,
        name: normalizeNameEntry(st?.name),
        location: normalizeLocation(st?.location)
    }));
    const pyStationsProjected = (py.stations ?? []).map((st) => ({
        id: st?.id ?? null,
        name: normalizeNameEntry(st?.name),
        location: normalizeLocation(st?.location)
    }));
    check('font:stations', browserStationsProjected, pyStationsProjected);

    const browserInstances = Array.isArray(browser.font?.instances)
        ? (browser.font.instances as Array<{
              name?: unknown;
              location?: unknown;
          }>)
        : [];
    const browserInstancesProjected = browserInstances.map((inst) => ({
        name: normalizeNameEntry(inst?.name),
        location: normalizeLocation(inst?.location)
    }));
    const pyInstancesProjected = (py.instances ?? []).map((inst) => ({
        name: normalizeNameEntry(inst?.name),
        location: normalizeLocation(inst?.location)
    }));
    check('font:instances', browserInstancesProjected, pyInstancesProjected);

    // 6. Font names (designer)
    const browserDesigner = normalizeNameEntry(
        (browser.font?.info as Record<string, unknown> | undefined)?.designer
    );
    const pyDesigner = normalizeNameEntry(py.names?.designer);
    check('names:designer', browserDesigner, pyDesigner);

    // 7. Font format_specific (CT-19, excluding cloud metadata keys)
    const browserFormatSpecific =
        (browser.font?.info as Record<string, unknown> | undefined)
            ?.format_specific ?? null;
    const pyFormatSpecific = py.formatSpecific ?? null;
    check('font:format_specific', browserFormatSpecific, pyFormatSpecific);

    // 8. Features and featureSet (CT-4)
    check('features', browser.features ?? null, py.features ?? null);
    check('featureSet', browser.featureSet ?? null, py.featureSet ?? null);

    return diffs;
}

export class CloudCollabPyPeer {
    private readonly request: APIRequestContext;
    private readonly ownerSession: CloudCollabUserSession;
    private readonly roomId: string;
    private readonly apiUrl: string;
    private readonly glyphNames: string[];
    private readonly newPrefix: string;
    private tokenId: string | null = null;
    private apiToken: string | null = null;
    private child: ChildProcessWithoutNullStreams | null = null;
    private rl: readline.Interface | null = null;
    private stderrLines: string[] = [];
    private pendingResolve: ((line: string) => void) | null = null;
    private pendingReject: ((err: Error) => void) | null = null;
    private commandTail: Promise<unknown> = Promise.resolve();
    private closed = false;

    private constructor(options: {
        request: APIRequestContext;
        ownerSession: CloudCollabUserSession;
        roomId: string;
        apiUrl: string;
        glyphNames: string[];
        newPrefix: string;
    }) {
        this.request = options.request;
        this.ownerSession = options.ownerSession;
        this.roomId = options.roomId;
        this.apiUrl = options.apiUrl;
        this.glyphNames = options.glyphNames;
        this.newPrefix = options.newPrefix;
    }

    static async start(options: {
        request: APIRequestContext;
        ownerSession: CloudCollabUserSession;
        roomId: string;
        glyphNames: string[];
        newPrefix?: string;
        apiUrl?: string;
    }): Promise<CloudCollabPyPeer> {
        const peer = new CloudCollabPyPeer({
            request: options.request,
            ownerSession: options.ownerSession,
            roomId: options.roomId,
            apiUrl: options.apiUrl || LOCAL_WEBSITE_ORIGIN,
            glyphNames: options.glyphNames,
            newPrefix: options.newPrefix ?? 'fuzz.'
        });
        await peer.init();
        return peer;
    }

    private async mintApiToken(): Promise<{ id: string; token: string }> {
        const resp = await this.request.post(`${this.apiUrl}/api/auth/tokens`, {
            data: {
                name: 'fuzz-py-peer',
                scopes: ['cloud:read', 'cloud:write']
            },
            headers: {
                'Cookie': `session=${this.ownerSession.sessionToken}`,
                'Content-Type': 'application/json',
                'Origin': this.apiUrl,
                'Sec-Fetch-Site': 'same-origin',
                ...cloudCollabOperatorBrowserHeaders()
            },
            failOnStatusCode: false,
            // Of a connection the local server dropped, never of an answer.
            maxRetries: 2
        });
        const text = await resp.text();
        if (!resp.ok()) {
            throw new Error(
                `CloudCollabPyPeer: POST /api/auth/tokens failed (${resp.status()}): ${text}`
            );
        }
        const body = JSON.parse(text) as { id?: string; token?: string };
        if (!body?.id || !body?.token) {
            throw new Error(
                `CloudCollabPyPeer: POST /api/auth/tokens missing id/token: ${text}`
            );
        }
        return { id: body.id, token: body.token };
    }

    private async revokeApiToken(): Promise<void> {
        if (!this.tokenId) {
            return;
        }
        const id = this.tokenId;
        this.tokenId = null;
        await this.request
            .delete(
                `${this.apiUrl}/api/auth/tokens?id=${encodeURIComponent(id)}`,
                {
                    headers: {
                        'Cookie': `session=${this.ownerSession.sessionToken}`,
                        'Origin': this.apiUrl,
                        'Sec-Fetch-Site': 'same-origin',
                        ...cloudCollabOperatorBrowserHeaders()
                    },
                    failOnStatusCode: false
                }
            )
            .catch(() => {});
    }

    private async init(): Promise<void> {
        const { id, token } = await this.mintApiToken();
        this.tokenId = id;
        this.apiToken = token;

        const pythonBin = resolvePythonExecutable();
        const pythonPath = process.env.PYTHONPATH
            ? `${COUNTERPUNCH_PY_SRC}${path.delimiter}${process.env.PYTHONPATH}`
            : COUNTERPUNCH_PY_SRC;

        const child = spawn(pythonBin, [PYTHON_WORKER_PATH], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
                ...process.env,
                PYTHONPATH: pythonPath,
                COUNTERPUNCH_INSECURE_TLS: '1',
                PYTHONUNBUFFERED: '1'
            }
        });
        this.child = child;
        child.stderr.on('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8');
            for (const line of text.split('\n')) {
                if (line.trim()) {
                    this.stderrLines.push(line);
                    if (this.stderrLines.length > 50) {
                        this.stderrLines.shift();
                    }
                }
            }
        });
        child.on('exit', (code, signal) => {
            if (this.pendingReject) {
                const reject = this.pendingReject;
                this.pendingResolve = null;
                this.pendingReject = null;
                reject(
                    new Error(
                        `cloud-collab-py-peer.py exited unexpectedly (code=${code}, signal=${signal})\nstderr:\n${this.stderrLines.join('\n')}`
                    )
                );
            }
        });
        child.on('error', (err) => {
            if (this.pendingReject) {
                const reject = this.pendingReject;
                this.pendingResolve = null;
                this.pendingReject = null;
                reject(err);
            }
        });

        const rl = readline.createInterface({ input: child.stdout });
        this.rl = rl;
        rl.on('line', (line) => {
            if (this.pendingResolve) {
                const resolve = this.pendingResolve;
                this.pendingResolve = null;
                this.pendingReject = null;
                resolve(line);
            }
        });

        try {
            await this.sendCommand({
                cmd: 'open',
                api_url: this.apiUrl,
                token: this.apiToken,
                room_id: this.roomId,
                read_only: false
            });
        } catch (err) {
            await this.close().catch(() => {});
            throw err;
        }
    }

    private sendCommand<T extends { ok: boolean }>(
        payload: Record<string, unknown>,
        timeoutMs = 120000
    ): Promise<T> {
        const run = async (): Promise<T> => {
            if (this.closed || !this.child || this.child.killed) {
                throw new Error('CloudCollabPyPeer is already closed');
            }
            const responseLine = await new Promise<string>(
                (resolve, reject) => {
                    const timer = setTimeout(() => {
                        this.pendingResolve = null;
                        this.pendingReject = null;
                        reject(
                            new Error(
                                `CloudCollabPyPeer command '${String(payload.cmd)}' timed out after ${timeoutMs}ms\nstderr:\n${this.stderrLines.join('\n')}`
                            )
                        );
                    }, timeoutMs);
                    this.pendingResolve = (line) => {
                        clearTimeout(timer);
                        resolve(line);
                    };
                    this.pendingReject = (err) => {
                        clearTimeout(timer);
                        reject(err);
                    };
                    this.child!.stdin.write(`${JSON.stringify(payload)}\n`);
                }
            );
            const parsed = JSON.parse(responseLine) as T & {
                error?: string;
                traceback?: string;
            };
            if (!parsed.ok) {
                throw new Error(
                    `CloudCollabPyPeer '${String(payload.cmd)}' failed: ${parsed.error ?? 'unknown error'}${parsed.traceback ? `\n${parsed.traceback}` : ''}`
                );
            }
            return parsed;
        };
        const next = this.commandTail.then(run, run);
        this.commandTail = next.catch(() => {});
        return next;
    }

    /**
     * Pull the latest room state into the live Python handle and strictly
     * assert model parity against the converged browser `FuzzSnapshot`.
     */
    async pullAndVerify(
        browserSnapshot: FuzzSnapshot,
        label: string,
        options?: {
            shapeText?: string;
            shapeLocation?: Record<string, number>;
            shardIds?: string[];
        }
    ): Promise<{
        snapshot: PyPeerSnapshot;
        shaped?: PyShapedGlyph[];
        shardIds?: string[];
    }> {
        const resp = await this.sendCommand<{
            ok: true;
            pulledCount: number;
            shardIds?: string[];
            snapshot: PyPeerSnapshot;
            shaped?: PyShapedGlyph[];
        }>({
            cmd: 'pull_and_snapshot',
            glyph_names: this.glyphNames,
            new_prefix: this.newPrefix,
            ...(options?.shardIds !== undefined
                ? { shard_ids: options.shardIds }
                : {}),
            ...(options?.shapeText ? { shape_text: options.shapeText } : {}),
            ...(options?.shapeLocation
                ? { shape_location: options.shapeLocation }
                : {})
        });
        const diffs = diffPySnapshotAgainstBrowser(
            browserSnapshot,
            resp.snapshot
        );
        if (diffs.length > 0) {
            throw new Error(
                `${label}: counterpunch-py model diverged from browser snapshot (${diffs.length} diff(s)):\n${diffs.slice(0, 12).join('\n')}`
            );
        }
        return {
            snapshot: resp.snapshot,
            shaped: resp.shaped,
            shardIds: resp.shardIds
        };
    }

    /**
     * Execute a seeded mutation in `counterpunch-py` and push incremental Yjs v1
     * updates to the live cloud room.
     */
    async applyBidirectionalEdit(
        kind: PyPeerEditKind,
        params: Record<string, unknown> = {},
        options?: {
            skipPull?: boolean;
            expectPushError?: boolean;
            skipPush?: boolean;
        }
    ): Promise<PyPeerEditResult> {
        return this.sendCommand<PyPeerEditResult>({
            cmd: 'edit',
            kind,
            params,
            skip_pull: options?.skipPull === true,
            expect_push_error: options?.expectPushError === true,
            skip_push: options?.skipPush === true
        });
    }

    /**
     * Arm deterministic HTTP/network fault rules in the Python peer (`FH-11`).
     */
    async setFaults(rules: PyPeerFaultRule[]): Promise<void> {
        await this.sendCommand<{ ok: true }>({
            cmd: 'set_faults',
            rules
        });
    }

    async setPartLimits(
        maxPartBytes: number | null,
        targetPartBytes: number | null
    ): Promise<void> {
        await this.sendCommand<{ ok: true }>({
            cmd: 'set_part_limits',
            max_part_bytes: maxPartBytes,
            target_part_bytes: targetPartBytes
        });
    }

    /**
     * Clear all active fault rules in the Python peer.
     */
    async clearFaults(): Promise<void> {
        await this.setFaults([]);
    }

    /**
     * Fetch the fault-injection audit report from the Python peer.
     */
    async getFaultReport(options?: {
        clear?: boolean;
    }): Promise<PyPeerFaultReport> {
        return this.sendCommand<PyPeerFaultReport>({
            cmd: 'get_fault_report',
            clear: options?.clear === true
        });
    }

    /**
     * Retry `font.push()` on the live Python handle without mutating the font
     * (verifies `CT-3` `pending_base_sv` preservation after a failed push).
     */
    async retryPush(options?: { expectPushError?: boolean }): Promise<{
        ok: true;
        push: { pushed_shards: string[] };
        pushError?: string;
    }> {
        return this.sendCommand<{
            ok: true;
            push: { pushed_shards: string[] };
            pushError?: string;
        }>({
            cmd: 'retry_push',
            expect_push_error: options?.expectPushError === true
        });
    }

    /**
     * Open a brand-new `Font.open_cloud(..., read_only=True)` handle, verify
     * full snapshot parity against the browser, compile to SFNT, and shape.
     */
    async freshVerify(
        browserSnapshot: FuzzSnapshot,
        label: string,
        options: {
            shapeText: string;
            shapeLocation: Record<string, number>;
        }
    ): Promise<PyPeerFreshVerifyResult> {
        const resp = await this.sendCommand<PyPeerFreshVerifyResult>({
            cmd: 'fresh_verify',
            api_url: this.apiUrl,
            token: this.apiToken,
            room_id: this.roomId,
            glyph_names: this.glyphNames,
            new_prefix: this.newPrefix,
            shape_text: options.shapeText,
            shape_location: options.shapeLocation
        });
        const diffs = diffPySnapshotAgainstBrowser(
            browserSnapshot,
            resp.snapshot
        );
        if (diffs.length > 0) {
            throw new Error(
                `${label}: fresh counterpunch-py open_cloud diverged from browser snapshot (${diffs.length} diff(s)):\n${diffs.slice(0, 12).join('\n')}`
            );
        }
        if (!resp.sfnt.valid || resp.sfnt.byteLength <= 0) {
            throw new Error(
                `${label}: fresh counterpunch-py compile() produced invalid SFNT (${JSON.stringify(resp.sfnt)})`
            );
        }
        return resp;
    }

    async freshVerifyRaw(options?: {
        glyphNames?: string[];
        newPrefix?: string;
    }): Promise<PyPeerFreshVerifyResult> {
        return this.sendCommand<PyPeerFreshVerifyResult>({
            cmd: 'fresh_verify',
            api_url: this.apiUrl,
            token: this.apiToken,
            room_id: this.roomId,
            glyph_names: options?.glyphNames ?? this.glyphNames,
            new_prefix: options?.newPrefix ?? this.newPrefix
        });
    }

    async saveToCloud(name: string): Promise<PyPeerSaveToCloudResult> {
        return this.sendCommand<PyPeerSaveToCloudResult>({
            cmd: 'save_to_cloud',
            name,
            api_url: this.apiUrl,
            token: this.apiToken
        });
    }

    async close(): Promise<void> {
        if (this.closed) {
            return;
        }
        try {
            if (this.child && !this.child.killed) {
                await this.sendCommand({ cmd: 'close' }, 10000).catch(() => {});
            }
        } finally {
            this.closed = true;
            this.rl?.close();
            this.rl = null;
            if (this.child && !this.child.killed) {
                this.child.kill('SIGTERM');
            }
            this.child = null;
            await this.revokeApiToken();
        }
    }
}
