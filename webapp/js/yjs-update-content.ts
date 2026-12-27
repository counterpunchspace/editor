/**
 * Read what a Yjs update (v1) inserts without the document it belongs to.
 *
 * An unsent edit can outlive the content it was made in: the room moved it
 * and collected the old structs, so applying the update shows nothing. Its
 * bytes still hold every value it wrote. New content names its key; a value
 * written over an existing one names only the item it replaced, so its key
 * is lost with the room’s old state.
 */
import type { JsonValue } from './babelfont-extensions';

type ItemId = { client: number; clock: number };
type Item = ItemId & {
    length: number;
    origin: ItemId | null;
    /** The shared type it sits in, or a root’s name; null when unnamed. */
    parent: ItemId | string | null;
    key: string | null;
    content:
        | { kind: 'values'; values: JsonValue[] }
        | { kind: 'text'; text: string }
        | { kind: 'map' | 'list' }
        | { kind: 'other' };
    update: number;
    children: Item[];
};

export type InsertedEntry = {
    key: string;
    value: JsonValue;
    /** Index of the update that inserted it. */
    update: number;
    /** False once a later update removed it again. */
    live: boolean;
};

export type YjsUpdateContent = {
    /** Entries added to a map the updates don’t hold, as the last one left them. */
    inserted: InsertedEntry[];
    /** Per update: values whose key only the old document knew. */
    unnamed: JsonValue[][];
    /** Per update: whether it removed or overwrote content only the old document knew. */
    replacesOld: boolean[];
};

class ByteReader {
    private _at = 0;
    private readonly _view: DataView;
    constructor(private readonly _bytes: Uint8Array) {
        this._view = new DataView(
            _bytes.buffer,
            _bytes.byteOffset,
            _bytes.byteLength
        );
    }
    byte(): number {
        if (this._at >= this._bytes.length)
            throw new Error('Yjs update ends too early');
        return this._bytes[this._at++];
    }
    uint(): number {
        let value = 0;
        let factor = 1;
        for (;;) {
            const byte = this.byte();
            value += (byte & 0x7f) * factor;
            if (byte < 0x80) return value;
            factor *= 128;
        }
    }
    private _int(): number {
        const first = this.byte();
        const sign = first & 0x40 ? -1 : 1;
        let value = first & 0x3f;
        let factor = 64;
        for (let byte = first; byte & 0x80; factor *= 128) {
            byte = this.byte();
            value += (byte & 0x7f) * factor;
        }
        return sign * value;
    }
    bytes(): Uint8Array {
        const length = this.uint();
        this._at += length;
        return this._bytes.subarray(this._at - length, this._at);
    }
    string(): string {
        return new TextDecoder().decode(this.bytes());
    }
    id(): ItemId {
        return { client: this.uint(), clock: this.uint() };
    }
    list<T>(read: () => T): T[] {
        return Array.from({ length: this.uint() }, read);
    }
    any(): JsonValue {
        const type = this.byte();
        switch (type) {
            case 125:
                return this._int();
            case 124:
                return this._view.getFloat32((this._at += 4) - 4);
            case 123:
                return this._view.getFloat64((this._at += 8) - 8);
            case 122:
                return Number(this._view.getBigInt64((this._at += 8) - 8));
            case 121:
                return false;
            case 120:
                return true;
            case 119:
                return this.string();
            case 118:
                return Object.fromEntries(
                    this.list(() => [this.string(), this.any()] as const)
                );
            case 117:
                return this.list(() => this.any());
            case 116:
                return [...this.bytes()];
            default:
                return null;
        }
    }
}

function readContent(
    reader: ByteReader,
    ref: number
): { content: Item['content']; length: number } {
    const one = (content: Item['content']) => ({ content, length: 1 });
    switch (ref) {
        case 1:
            return { content: { kind: 'other' }, length: reader.uint() };
        case 2: {
            const values = reader.list((): JsonValue => {
                const json = reader.string();
                return json === 'undefined' ? null : JSON.parse(json);
            });
            return {
                content: { kind: 'values', values },
                length: values.length
            };
        }
        case 3:
            reader.bytes();
            return one({ kind: 'other' });
        case 4: {
            const text = reader.string();
            return { content: { kind: 'text', text }, length: text.length };
        }
        case 5:
            reader.string();
            return one({ kind: 'other' });
        case 6:
            reader.string();
            reader.string();
            return one({ kind: 'other' });
        case 7: {
            const type = reader.uint();
            if (type === 3 || type === 5) reader.string();
            return one({
                kind: type === 1 ? 'map' : type === 0 ? 'list' : 'other'
            });
        }
        case 8: {
            const values = reader.list(() => reader.any());
            return {
                content: { kind: 'values', values },
                length: values.length
            };
        }
        case 9:
            reader.string();
            reader.any();
            return one({ kind: 'other' });
        default:
            throw new Error(`Yjs update holds unknown content ${ref}`);
    }
}

const itemKey = ({ client, clock }: ItemId): string => `${client}:${clock}`;

/** `updates` are the unsent edits of one document, in the order they were made. */
export function readYjsUpdateContent(
    updates: readonly Uint8Array[]
): YjsUpdateContent {
    /** Every clock of every item here, so an id into a run finds it. */
    const items = new Map<string, Item>();
    const ordered: Item[] = [];
    const deleted = new Set<string>();
    const replacesOld = updates.map(() => false);
    updates.forEach((bytes, update) => {
        const reader = new ByteReader(bytes);
        reader.list(() => {
            const structs = reader.uint();
            const client = reader.uint();
            let clock = reader.uint();
            for (let index = 0; index < structs; index += 1) {
                const info = reader.byte();
                const ref = info & 0x1f;
                if (ref === 0 || ref === 10) {
                    clock += reader.uint();
                    continue;
                }
                const origin = info & 0x80 ? reader.id() : null;
                const right = info & 0x40 ? reader.id() : null;
                let parent: Item['parent'] = null;
                let key: string | null = null;
                if (!origin && !right) {
                    parent =
                        reader.uint() === 1 ? reader.string() : reader.id();
                    if (info & 0x20) key = reader.string();
                }
                const { content, length } = readContent(reader, ref);
                const item: Item = {
                    client,
                    clock,
                    length,
                    origin: origin ?? right,
                    parent,
                    key,
                    content,
                    update,
                    children: []
                };
                if (!items.has(itemKey(item))) {
                    ordered.push(item);
                    for (let at = 0; at < length; at += 1)
                        items.set(itemKey({ client, clock: clock + at }), item);
                }
                clock += length;
            }
        });
        reader.list(() => {
            const client = reader.uint();
            reader.list(() => {
                const clock = reader.uint();
                const length = reader.uint();
                for (let at = 0; at < length; at += 1) {
                    const id = itemKey({ client, clock: clock + at });
                    if (items.has(id)) deleted.add(id);
                    else replacesOld[update] = true;
                }
            });
        });
    });

    const entries: Item[] = [];
    const unnamed: JsonValue[][] = updates.map(() => []);
    for (const item of ordered) {
        const before = item.origin && items.get(itemKey(item.origin));
        if (before) {
            item.parent = before.parent;
            item.key = before.key;
        }
        if (item.parent === null) {
            if (item.content.kind === 'values')
                unnamed[item.update].push(...item.content.values);
            else if (item.content.kind === 'text')
                unnamed[item.update].push(item.content.text);
            continue;
        }
        const parent =
            typeof item.parent === 'string'
                ? undefined
                : items.get(itemKey(item.parent));
        if (parent) parent.children.push(item);
        else if (item.key !== null) entries.push(item);
    }
    const isDeleted = (item: Item) => deleted.has(itemKey(item));
    const valueOf = (item: Item): JsonValue => {
        const { content } = item;
        const inside = item.children.filter((child) => !isDeleted(child));
        switch (content.kind) {
            case 'values':
                return content.values[content.values.length - 1] ?? null;
            case 'text':
                return content.text;
            case 'map':
                return Object.fromEntries(
                    inside.flatMap((child) =>
                        child.key === null ? [] : [[child.key, valueOf(child)]]
                    )
                );
            case 'list':
                return inside.flatMap((child) =>
                    child.content.kind === 'values'
                        ? child.content.values
                        : [valueOf(child)]
                );
            default:
                return null;
        }
    };
    return {
        inserted: entries.flatMap((item) =>
            item.key === null
                ? []
                : [
                      {
                          key: item.key,
                          value: valueOf(item),
                          update: item.update,
                          live: !isDeleted(item)
                      }
                  ]
        ),
        unnamed,
        replacesOld
    };
}
