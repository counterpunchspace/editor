/**
 * The order in which a document’s rows of the write-ahead log apply.
 *
 * Several windows can write to one log, each what it knows of, so a row can
 * stand before one it builds on. The room refuses such a row, and restoring
 * would stop at it. The rows say themselves what they build on: a row waits
 * for every row that brings changes it needs. Changes that no row brings are
 * in the room already.
 */
import * as Y from './rust-yrs';
import { ClockGapError, assertUpdateIntegrates } from './yjs-update-integrity';

type WalRow = { documentId: string; updateBytes: Uint8Array };

/** Beyond every clock that a document reaches. */
const ALL_CLOCKS = 0x7fffffff;

const varUint = (value: number): number[] =>
    value < 128
        ? [value]
        : [(value % 128) | 128, ...varUint(Math.floor(value / 128))];

/** An update in which `client` wrote the clocks `from`–`to`, long collected. */
const collectedClocks = (client: number, from: number, to: number) =>
    new Uint8Array([
        ...[1, 1, ...varUint(client), ...varUint(from)],
        ...[0, ...varUint(to - from), 0]
    ]);

/** By client, where the changes an update writes start and end. */
function writtenClocks(update: Uint8Array): Map<number, [number, number]> {
    try {
        const { minClocks, maxClocks } = Y.inspectYjsUpdateV1(update);
        return new Map(
            Object.entries(minClocks).map(([client, start]) => [
                Number(client),
                [start, maxClocks[client]]
            ])
        );
    } catch {
        // Not readable: it stays where it is, and applying it says why.
        return new Map();
    }
}

type Entry<T> = {
    row: T;
    written: Map<number, [number, number]>;
    /** The first clock it was found to lack. */
    lacks?: { client: number; need: number };
};

/**
 * A stand-in for the document as far as the room has it, given the rows still
 * left: of every client it has the clocks before the first that such a row
 * brings. Only the clocks count for the order, not what they contain.
 */
class KnownClocks<T extends WalRow> {
    private _doc = new Y.Doc();
    private _knownUntil = new Map<number, number>();
    private _placedUntil = new Map<number, number>();
    /** By client, the ranges that rows write, the first one last. */
    private _writers = new Map<number, Array<[number, number]>>();

    constructor(entries: ReadonlyArray<Entry<T>>) {
        for (const { written } of entries)
            for (const [client, range] of written) {
                const ranges = this._writers.get(client);
                if (ranges) ranges.push(range);
                else this._writers.set(client, [range]);
            }
        for (const [client, ranges] of this._writers) {
            ranges.sort(([a], [b]) => b - a);
            this._advance(client);
        }
    }

    place({ written }: Entry<T>): void {
        for (const [client, [, end]] of written) {
            this._placedUntil.set(client, Math.max(this._placed(client), end));
            this._advance(client);
        }
    }

    fits(entry: Entry<T>): boolean {
        const { lacks } = entry;
        // Two windows that built on each other’s edits in turn: asking about
        // every waiting row after every placed one would take seconds.
        if (lacks && this._knownClock(lacks.client) < lacks.need) return false;
        try {
            assertUpdateIntegrates(this._doc, entry.row.updateBytes, 'log');
            return true;
        } catch (error) {
            if (!(error instanceof ClockGapError)) return true;
            const { client } = error;
            if (this._writers.has(client)) {
                entry.lacks = error;
                return false;
            }
            this._writers.set(client, []);
            this._advance(client);
            return this.fits(entry);
        }
    }

    destroy(): void {
        this._doc.destroy();
    }

    private _knownClock(client: number): number {
        return this._knownUntil.get(client) ?? 0;
    }

    private _placed(client: number): number {
        return this._placedUntil.get(client) ?? 0;
    }

    private _advance(client: number): void {
        const placed = this._placed(client);
        const ranges = this._writers.get(client) ?? [];
        while (ranges.length && ranges[ranges.length - 1][1] <= placed)
            ranges.pop();
        const next = ranges[ranges.length - 1];
        const until = next ? Math.max(next[0], placed) : ALL_CLOCKS;
        const from = this._knownClock(client);
        if (until <= from) return;
        Y.applyUpdate(this._doc, collectedClocks(client, from, until));
        this._knownUntil.set(client, until);
    }
}

function orderDocumentRows<T extends WalRow>(rows: readonly T[]): T[] {
    const left = rows.map((row) => ({
        row,
        written: writtenClocks(row.updateBytes)
    }));
    const known = new KnownClocks(left);
    const ordered: T[] = [];
    try {
        while (left.length) {
            const index = left.findIndex((entry) => known.fits(entry));
            // None fits when an update has a hole: it goes as it came.
            const [next] = left.splice(Math.max(index, 0), 1);
            known.place(next);
            ordered.push(next.row);
        }
    } finally {
        known.destroy();
    }
    return ordered;
}

/** `rows` with each document’s in an order in which they fit. */
export function inCausalOrder<T extends WalRow>(rows: readonly T[]): T[] {
    const byDocument = new Map<string, T[]>();
    for (const row of rows) {
        const list = byDocument.get(row.documentId);
        if (list) list.push(row);
        else byDocument.set(row.documentId, [row]);
    }
    const next = new Map(
        [...byDocument].map(([documentId, list]) => [
            documentId,
            (list.length > 1 ? orderDocumentRows(list) : list).values()
        ])
    );
    return rows.map((row) => next.get(row.documentId)!.next().value!);
}
