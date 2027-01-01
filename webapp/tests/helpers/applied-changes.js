/** Changes of every kind to a font, and the routes that record them. */
import {
    toWireReplayValues,
    withFullReplayValues
} from '../../js/collaboration-message';
import { applyFontDiffToLiveFont } from '../../js/font-diff/font-diff-apply';
import { computeFontDiff } from '../../js/font-diff/font-diff-model';
import { PatchSyncEngine } from '../../js/patch-sync-engine';
import { createSyntheticOperationsFromRustDocHandles } from '../../js/python-edit-recorder';
import {
    closeRustDoc,
    copyRustDoc,
    createRustDocRootView,
    getRustDocHandle,
    openRustDoc
} from '../../js/rust-doc-store';

/** What the engine said it couldn’t store; a test that expects none checks. */
export const notStored = [];
window.addEventListener('history-replay-blocked', ({ detail }) => {
    if (detail.reason === 'edit-not-stored') notStored.push(detail);
});

export const clone = (value) => JSON.parse(JSON.stringify(value));

/** Kept by the engine itself, or the same information in another form. */
export const DERIVED_KEYS = new Set([
    'glyphCatalog',
    'codepointIndex',
    'glyphOrder'
]);

/** What the format leaves out, because it says the same. */
const DEFAULTS = {
    active: [false],
    smooth: [false],
    hidden: [false],
    variable: [false],
    automatic: [false],
    is_background: [false],
    angle: [0],
    offset: [0],
    rotation: [0],
    order: ['RestOfTheWorld'],
    type: ['FreeFloating'],
    translation: ['[0,0]'],
    skew: ['[0,0]'],
    scale: ['[1,1]']
};
/** Members without an order; the documents keep them as a set. */
const isMemberList = (value, key, owner) =>
    Array.isArray(value) &&
    (key === 'codepoints' || /_kern_groups$/.test(owner));

export function canonical(value, key = '', owner = '') {
    if (Array.isArray(value)) {
        const items = value.map((item) => canonical(item));
        return isMemberList(value, key, owner) ? items.sort() : items;
    }
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.keys(value)
            .filter((name) => !DERIVED_KEYS.has(name))
            .sort()
            .map((name) => [name, canonical(value[name], name, key)])
            .filter(
                ([name, item]) =>
                    item !== undefined &&
                    item !== null &&
                    !(
                        typeof item === 'object' &&
                        Object.keys(item).length === 0
                    ) &&
                    !DEFAULTS[name]?.includes(
                        typeof item === 'object' ? JSON.stringify(item) : item
                    )
            )
    );
}

export function firstDifference(a, b, path = '') {
    if (a === b) return null;
    if (
        a &&
        b &&
        typeof a === 'object' &&
        typeof b === 'object' &&
        Array.isArray(a) === Array.isArray(b)
    ) {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
            const found = firstDifference(a[key], b[key], `${path}.${key}`);
            if (found) return found;
        }
        return null;
    }
    return `${path}: ${JSON.stringify(a)?.slice(0, 60)} ≠ ${JSON.stringify(b)?.slice(0, 60)}`;
}

/** Ids say which item it is; they are never edited. */
const IDENTITY_KEYS = new Set(['id', 'type']);
const REFERENCE_KEYS = new Set([
    'master',
    'reference',
    'background_layer_id',
    'nodetype',
    'category',
    'direction',
    'order',
    'tag'
]);

let nextId = 0;
/** The next change then makes the same ids as the last one did. */
export const restartIds = () => void (nextId = 0);
function asNewItem(item) {
    const copy = clone(item);
    const renew = (value) => {
        if (!value || typeof value !== 'object') return;
        if (typeof value.id === 'string') value.id = `new-${nextId++}`;
        Object.values(value).forEach(renew);
    };
    renew(copy);
    if (copy && typeof copy === 'object' && typeof copy.name === 'string')
        copy.name += '.new';
    if (Array.isArray(copy) && typeof copy[0] === 'string') copy[0] += 'x';
    return typeof copy === 'number'
        ? copy + 1000
        : typeof copy === 'string'
          ? `${copy}.new`
          : copy;
}

/** Without these the documents refuse the item, with a message. */
const REQUIRED_KEYS = new Set([
    'name',
    'layers',
    'width',
    'offset',
    'master',
    'nodes',
    'closed',
    'x',
    'y',
    'nodetype',
    'reference'
]);

/** What `path` of `base` is in `font`, which may have its lists changed. */
export function follow(base, font, path) {
    let [was, is] = [base, font];
    for (const segment of path) {
        if (Array.isArray(was) && typeof segment === 'number') {
            const item = was[segment];
            const id = item?.id ?? item?.tag;
            const isTagged =
                Array.isArray(item) &&
                typeof item[0] === 'string' &&
                item[1]?.code !== undefined;
            const nth = (list, tag) => list.filter((other) => other[0] === tag);
            is = id
                ? is?.find((other) => (other?.id ?? other?.tag) === id)
                : isTagged
                  ? nth(is, item[0])[nth(was, item[0]).indexOf(item)]
                  : is?.[segment];
        } else is = is?.[segment];
        was = was[segment];
    }
    return is;
}

/** Every single change of `value` as `[what, (font) => void]`. */
function* changesOf(base, value = base, path = []) {
    const at = (font) => follow(base, font, path.slice(0, -1));
    const last = path[path.length - 1];
    const label = path.join('.');
    const isTuple =
        Array.isArray(value) &&
        value.every((item) => typeof item === 'number') &&
        /(^|\.)(version|translation|scale|skew)$|\.map\.\d+$/.test(label);
    if (typeof value === 'number')
        yield [`change ${label}`, (font) => void (at(font)[last] = value + 1)];
    else if (typeof value === 'boolean')
        yield [`change ${label}`, (font) => void (at(font)[last] = !value)];
    else if (
        typeof value === 'string' &&
        !IDENTITY_KEYS.has(last) &&
        !REFERENCE_KEYS.has(last) &&
        last !== 'date'
    )
        yield [
            `change ${label}`,
            (font) => void (at(font)[last] = `${value}x`)
        ];
    if (Array.isArray(value) && !isTuple) {
        if (!/features\.features\.\d+$/.test(label)) {
            yield [
                `remove first of ${label}`,
                (font) =>
                    void (path.length ? at(font)[last] : font).splice(0, 1)
            ];
            yield [
                `insert first in ${label}`,
                (font) => at(font)[last].unshift(asNewItem(value[0]))
            ];
            yield [
                `append to ${label}`,
                (font) => at(font)[last].push(asNewItem(value[0]))
            ];
            if (value.length > 1)
                yield [`reorder ${label}`, (font) => at(font)[last].reverse()];
            yield [`empty ${label}`, (font) => void (at(font)[last] = [])];
        }
    }
    if (!value || typeof value !== 'object') return;
    for (const key of Object.keys(value)) {
        const inner = Array.isArray(value) ? Number(key) : key;
        if (
            !Array.isArray(value) &&
            !IDENTITY_KEYS.has(key) &&
            // Of a font name, `name` is a text like any other.
            !(REQUIRED_KEYS.has(key) && path.includes('glyphs')) &&
            path.length
        )
            yield [
                `delete ${[...path, key].join('.')}`,
                (font) => {
                    const owner = follow(base, font, path);
                    delete owner[key];
                }
            ];
        yield* changesOf(base, value[key], [...path, inner]);
    }
    if (
        !Array.isArray(value) &&
        /(^|\.)(kerning|kerning_rtl|metrics|format_specific|first_kern_groups|second_kern_groups|classes|prefixes|location|names|dflt)$/.test(
            label
        )
    ) {
        const [sample] = Object.keys(value);
        if (sample !== undefined)
            yield [
                `add to ${label}`,
                (font) => {
                    follow(base, font, path)[`${sample}New`] = clone(
                        value[sample]
                    );
                }
            ];
    }
}

/** One of each kind: items of a list are changed alike. */
export function distinctChangesOf(font) {
    const base = clone(font);
    for (const key of DERIVED_KEYS) delete base[key];
    const kinds = new Map();
    for (const [what, change] of changesOf(base)) {
        // A rename also changes what refers to the glyph: see the tests of it.
        if (/^change glyphs\.\d+\.name$/.test(what)) continue;
        const kind = what.replace(/\.\d+(?=\.|$)/g, '.*');
        if (!kinds.has(kind)) kinds.set(kind, { what, change });
    }
    return [...kinds.values()];
}
/** Write `next` into the model and record it, as a finished script does. */
export function runScript(engine, next) {
    const handle = getRustDocHandle(engine._docView());
    const before = copyRustDoc(handle);
    const root = createRustDocRootView(handle);
    for (const key of new Set([...Object.keys(root), ...Object.keys(next)]))
        if (!(key in next)) delete root[key];
        else if (firstDifference(clone(root[key] ?? null), clone(next[key])))
            root[key] = clone(next[key]);
    const operations = createSyntheticOperationsFromRustDocHandles(
        before,
        handle,
        null,
        root
    );
    closeRustDoc(before);
    engine.beginTransaction('Script', null, {
        compileChangeSource: 'python',
        compileEditType: null
    });
    if (operations.length)
        engine.applySyntheticChangeSet('Script', operations, {
            ignoreRecordingSuppression: true,
            compileChangeSource: 'python',
            compileEditType: null
        });
    engine.endTransaction();
}

/** The Assistant’s work on a copy of the font. */
export function stage(engine, next) {
    const base = copyRustDoc(getRustDocHandle(engine._docView()));
    const work = openRustDoc(clone(next));
    const diff = computeFontDiff(base, work);
    closeRustDoc(base);
    closeRustDoc(work);
    return diff;
}

export const applyStaged = (engine, diff, allowOverwriteConflicts = false) =>
    applyFontDiffToLiveFont(diff, {
        label: 'Apply',
        liveHandle: getRustDocHandle(engine._docView()),
        bridge: engine,
        allowOverwriteConflicts
    });

export const LAYOUTS = {
    'layout 1': null,
    'layout 2': { version: 2, catalogBuckets: 2, kerningBuckets: 2 }
};

export function open(font, layout) {
    const engine = new PatchSyncEngine('window');
    engine.initFromJson(clone(font));
    if (layout) engine.adoptRoomLayout(layout, { seedsWholeAsset: true });
    return engine;
}

/** What a window that loads the font now gets. */
export function stored(engine) {
    const reader = new PatchSyncEngine('reader');
    reader.applyDocumentSetState(engine.encodeDocumentSet());
    const font = canonical(clone(reader.getFontJsonSnapshot()));
    reader.destroy();
    return font;
}

export const modelOf = (engine) => {
    engine.settleNames();
    return canonical(clone(engine._docView()));
};

/**
 * What `engine` sends, as it arrives: a linked window gets the values that
 * undo needs, a collaborator gets less and can’t undo it.
 */
export const sendTo = (engine, receive, to = 'linked window') =>
    engine.onLocalUpdate((update, message, entries, documentId) =>
        to === 'collaborator'
            ? receive(
                  update,
                  undefined,
                  [toWireReplayValues(message)],
                  documentId,
                  {
                      captureInUndo: false,
                      fromCollaborator: true
                  }
              )
            : receive(
                  update,
                  undefined,
                  [withFullReplayValues(message, entries)],
                  documentId,
                  {}
              )
    );

/**
 * A second window, kept up to date by what the first one sends. With `random`
 * it gets the packets of each step when it is read, those of different
 * documents in any order.
 */
export function follower(engine, { to, random } = {}) {
    const peer = new PatchSyncEngine('follower');
    peer.applyDocumentSetState(engine.encodeDocumentSet());
    const waiting = [];
    sendTo(
        engine,
        (...packet) =>
            random ? waiting.push(packet) : peer.applyRemoteUpdate(...packet),
        to
    );
    const settle = peer.settleNames.bind(peer);
    peer.settleNames = () => {
        while (waiting.length) {
            const [, , , id] = waiting[random(waiting.length)];
            const at = waiting.findIndex((packet) => packet[3] === id);
            peer.applyRemoteUpdate(...waiting.splice(at, 1)[0]);
        }
        settle();
    };
    return peer;
}
