/**
 * Random simultaneous edits by three people, one with a linked window, on
 * real engines: every structural edit is in the final drawing’s ancestry, or
 * its author was told, or it is one of the limits named below; and nobody is
 * told without a loss (CT-95). No undo or redo, in any window, changes a
 * position, flag or kerning value that somebody else set last, as its window
 * knows it, and none is refused unless somebody else changed what it is about
 * (CT-106). Each sequence runs twice: with edits of the model, and with whole
 * drawings, as the canvas commits them.
 *
 * STRUCTURAL_FUZZ_SEEDS=2000 runs more sequences, STRUCTURAL_FUZZ_FIRST=17
 * starts at a seed.
 */
const { IDBFactory } = require('fake-indexeddb');
const {
    FROM_COLLABORATOR,
    FROM_LINKED,
    FROM_MAIN,
    GLYPH,
    closeWindows,
    commitDrawings,
    compacted,
    correct,
    drawingOf,
    messageFor,
    openWindow,
    receive,
    stored,
    use
} = require('./helpers/structural-edits');
const { CloudLiveSession } = require('../js/cloud-live-session');
const Y = require('../js/rust-yrs');

const SEEDS = Number(process.env.STRUCTURAL_FUZZ_SEEDS ?? 40);
const FIRST = Number(process.env.STRUCTURAL_FUZZ_FIRST ?? 1);
const STEPS = 45;

// jsdom has none. The copies must be of this realm, as in a browser.
global.structuredClone ??= (value) =>
    value instanceof Uint8Array
        ? value.slice()
        : Array.isArray(value)
          ? value.map(global.structuredClone)
          : value && typeof value === 'object'
            ? Object.fromEntries(
                  Object.entries(value).map(([key, entry]) => [
                      key,
                      global.structuredClone(entry)
                  ])
              )
            : value;

function randomFrom(seed) {
    let state = (seed * 2654435761) >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
}

const keyOf = ([client, clock]) => `${client}:${clock}`;
const inRanges = ([client, clock], ranges) =>
    ranges.some(
        ([owner, start, length]) =>
            owner === client && clock >= start && clock < start + length
    );
const content = (structure) => {
    const { g: _generation, ...rest } = JSON.parse(structure);
    return JSON.stringify(rest);
};

/** What a structure draws, whatever its shapes and nodes are called. */
const drawn = (structure) =>
    JSON.parse(structure).shapes.map(({ k, c, t, s }) => ({ k, c, t, s }));

const PAIRS = ['A:A', 'A:b', 'b:A'];

/** What an undo must leave alone, by the area of the font it is in. */
function values(win) {
    const found = new Map();
    const font = win.engine.captureYDocFontJson();
    const note = (area, name, value) => {
        found.set(`${area}|${name}`, JSON.stringify(value));
    };
    font.masters.forEach(({ kerning }, index) => {
        for (const pair of PAIRS)
            note(`masters ${index} kerning ${pair}`, '', kerning[pair] ?? null);
    });
    for (const { name, exported, layers } of font.glyphs) {
        note(`glyphs ${name} exported`, '', exported);
        for (const { id: station, shapes, anchors, width } of layers) {
            const drawing = `glyphs ${name} layers ${station}`;
            note(`${drawing} width`, '', width);
            for (const { id, x, y } of anchors ?? [])
                note(`${drawing} anchors`, id, [x, y]);
            for (const { id, closed, transform, nodes = [] } of shapes) {
                if (transform) note(`${drawing} shapes`, id, transform);
                else note(`${drawing} shapes`, id, closed);
                for (const { id: node, x, y, nodetype, smooth } of nodes) {
                    note(`${drawing} shapes`, node, [x, y]);
                    note(`${drawing} shapes`, `${node} flags`, [
                        nodetype,
                        !!smooth
                    ]);
                }
            }
        }
    }
    return found;
}

/** The area a history entry’s path is in; a part of a drawing counts whole. */
function areaOf(path) {
    const [root, item, key, ...rest] = path.split(/[.:]/);
    if (root === 'masters')
        return [root, item, key, rest.join(':')].join(' ').trim();
    const [station, part] = rest;
    // Points have their positions beside the structure.
    const named = part === 'nodePositionsById' ? 'shapes positions' : part;
    return [root, item, key, station, named].filter(Boolean).join(' ');
}
const overlaps = (one, other) =>
    `${one} `.startsWith(`${other} `) || `${other} `.startsWith(`${one} `);
/** A glyph gets or loses a drawing. */
const isDrawingSet = (area) => /^glyphs \S+ layers \S+$/.test(area);
/**
 * An edit is about its own area. And a structural edit is about all drawings
 * of the glyph, which must stay alike: one that was added or removed since
 * wouldn’t get it, and one brought back wouldn’t have what the others got.
 */
const isAbout = (own, theirs) => {
    if (overlaps(own, theirs)) return true;
    const isOneGlyph =
        own.split(' ').slice(0, 3).join() ===
        theirs.split(' ').slice(0, 3).join();
    return (
        isOneGlyph &&
        (isDrawingSet(own) ||
            (isDrawingSet(theirs) && /(shapes|anchors)$/.test(own)))
    );
};
const areasOf = (changes) => changes.map(({ path }) => areaOf(path));

class Sequence {
    constructor(seed, commitsDrawings) {
        this.commitsDrawings = commitsDrawings;
        this.random = randomFrom(seed);
        /** Every structure anyone wrote, by entry. */
        this.written = new Map();
        this.told = [];
        this.suppressed = [];
        /** By entry, the structure it and a simultaneous twin replaced. */
        this.twins = new Map();
        this.log = [];
        this.steps = [];
        /** Packets in the order the room took them. */
        this.sent = [];
        this.windowCount = 0;
        this.deletions = 0;
        this.refused = 0;
        /** By window: each value, and whether somebody else set it. */
        this.values = new WeakMap();
        this.ticks = 0;
        /** What others changed in the user’s windows, and when it got there. */
        this.theirs = new Map();
        /** Every edit by its history item: when it was made, and where. */
        this.items = new Map();
        this.keptForOthers = 0;
        const author = openWindow('main-0', null, this.clientId());
        this.room = new Map(
            author.engine.encodeDocumentSet().map(({ documentId, bytes }) => {
                const doc = new Y.Doc();
                Y.applyUpdate(doc, bytes);
                return [documentId, doc];
            })
        );
        this.users = [
            this.user('main', author),
            this.user('B'),
            this.user('C')
        ];
        this.openLinked();
        for (const entry of author.engine._docForId(GLYPH).structureEntries())
            this.base = entry.item;
    }

    /** Notes who set what since the last call; a gone item’s stays. */
    noteValues(win, isTheirs) {
        const isNew = !this.values.has(win);
        const known = this.values.get(win) ?? new Map();
        for (const [id, value] of values(win))
            if (known.get(id)?.value !== value) {
                known.set(id, { value, isTheirs: isTheirs && !isNew });
                if (isTheirs && !isNew)
                    this.noteTheirs(win, [id.split('|')[0]]);
            }
        this.values.set(win, known);
        return known;
    }

    /** What the user’s other window set to the same value is their own. */
    noteAgreed(win, source) {
        const sources = this.noteValues(source, false);
        for (const [id, known] of this.values.get(win)) {
            const same = sources.get(id);
            if (same && !same.isTheirs && same.value === known.value)
                known.isTheirs = false;
        }
    }

    userOf(win) {
        return win.name.startsWith('linked') ? 'main' : win.name.split('-')[0];
    }

    noteTheirs(win, areas) {
        const user = this.userOf(win);
        const known = this.theirs.get(user) ?? [];
        this.ticks += 1;
        for (const area of areas) known.push({ area, at: this.ticks });
        this.theirs.set(user, known);
    }

    itemKey(win, id) {
        return id.includes(':') ? id : `${win.name}:${id}`;
    }

    /** The areas of what the user’s other window has and this one hasn’t. */
    waitingFor(user, win) {
        const packets =
            win === user.linked
                ? user.toLinked.flatMap(([packet]) => packet ?? [])
                : (user.linked?.out ?? []);
        return packets.flatMap(({ message }) => areasOf(message.changes));
    }

    /**
     * Two windows of one user can collide, too. Whatever either did there
     * before may no longer stand.
     */
    noteCollisions(user, win, packets) {
        const waiting = this.waitingFor(user, win);
        const made = packets.flatMap(({ message }) => areasOf(message.changes));
        this.noteTheirs(
            win,
            made.filter((area) => waiting.some((other) => isAbout(area, other)))
        );
    }

    /** Notes the history items a window made since the last call. */
    noteItems(user, win) {
        const unaware = this.waitingFor(user, win);
        this.ticks += 1;
        for (const entry of win.engine.getChangeLog()) {
            if (entry.historyAction !== 'change') continue;
            const key = this.itemKey(win, entry.historyItemId);
            const item = this.items.get(key) ?? {
                at: this.ticks,
                unaware,
                areas: new Set()
            };
            item.areas.add(areaOf(entry.path));
            this.items.set(key, item);
        }
    }

    /** Whether a change from elsewhere met what an edit is about. */
    isInTheWay(win, id) {
        const item = this.items.get(this.itemKey(win, id));
        const since = (this.theirs.get(this.userOf(win)) ?? []).flatMap(
            ({ area, at }) => (at > item.at ? [area] : [])
        );
        return [...item.areas].some((area) =>
            [...since, ...item.unaware].some((theirs) => isAbout(area, theirs))
        );
    }

    pick(list) {
        return list[Math.floor(this.random() * list.length)];
    }

    clientId() {
        return 1 + Math.floor(this.random() * 2 ** 31);
    }

    roomState() {
        return [...this.room].map(([documentId, doc]) => ({
            documentId,
            bytes: Y.encodeStateAsUpdate(doc)
        }));
    }

    user(name, win = null) {
        return {
            name,
            win:
                win ??
                openWindow(`${name}-0`, this.roomState(), this.clientId()),
            /** Packets for the room, then those it hasn’t acknowledged. */
            pending: [],
            unacknowledged: [],
            cursor: this.sent.length
        };
    }

    openLinked() {
        const main = this.users[0];
        main.linked = openWindow(
            `linked-${(this.windowCount += 1)}`,
            main.win.engine.encodeDocumentSet(),
            this.clientId()
        );
        main.toLinked = [];
    }

    /** Notes the structures a window wrote and has not sent. */
    note(user, win) {
        for (const { update, documentId } of win.out) {
            if (documentId !== GLYPH) continue;
            const { written } = Y.structuresInUpdateV1(update);
            for (const { item, base, structure } of written) {
                const key = keyOf(item);
                if (!this.written.has(key))
                    this.written.set(key, {
                        item,
                        base,
                        structure,
                        user: user.name
                    });
            }
        }
    }

    /** The packets a window made since the last call. */
    take(user, win) {
        return win.out.splice(0).map((packet) => ({
            ...packet,
            by: user.name
        }));
    }

    collect(user) {
        const own = this.take(user, user.win);
        user.pending.push(...own);
        user.toLinked?.push(...own.map((packet) => [packet, FROM_MAIN]));
    }

    /** Main applies its linked window’s edits and sends them on. */
    relay(user) {
        if (!user.linked) return;
        const packets = this.take(user, user.linked);
        for (const packet of packets) {
            this.apply(user.win, [packet], FROM_LINKED);
            this.noteAgreed(user.win, user.linked);
        }
        this.collect(user);
        user.toLinked.push([null, user.win.corrections.splice(0)]);
        user.pending.push(...packets);
    }

    send(user) {
        this.collect(user);
        for (const packet of user.pending.splice(0)) {
            Y.applyUpdate(this.room.get(packet.documentId), packet.update);
            if (packet.documentId === GLYPH)
                for (const { item } of Y.structuresInUpdateV1(packet.update)
                    .written)
                    this.written.get(keyOf(item)).isInRoom = true;
            this.sent.push(packet);
            user.unacknowledged.push(packet);
        }
    }

    apply(win, packets, options, batched = false) {
        if (!packets.length) return;
        this.noteValues(win, false);
        this.applyPackets(win, packets, options, batched);
        const isTheirs = options === FROM_COLLABORATOR;
        this.noteValues(win, isTheirs);
        if (isTheirs)
            this.noteTheirs(
                win,
                packets.flatMap(({ message }) => areasOf(message.changes))
            );
    }

    applyPackets(win, packets, options, batched) {
        const glyph = packets.filter(({ documentId }) => documentId === GLYPH);
        if (!batched || glyph.length < packets.length || glyph.length < 2) {
            receive(win, packets, options);
            return;
        }
        use(win);
        win.engine.applyRemoteUpdate(
            packets.map(({ update }) => update),
            undefined,
            packets.map((packet) => messageFor(packet, options)),
            GLYPH,
            options
        );
    }

    /** The next packets of the room, in its order, one by one or batched. */
    receive(user, count = 1 + Math.floor(this.random() * 6)) {
        const packets = this.sent.slice(user.cursor, user.cursor + count);
        user.cursor += packets.length;
        const theirs = packets.filter(({ by }) => by !== user.name);
        user.unacknowledged = user.unacknowledged.filter(
            (packet) => !packets.includes(packet)
        );
        this.collect(user);
        this.apply(user.win, theirs, FROM_COLLABORATOR, this.random() < 0.5);
        user.toLinked?.push(
            ...theirs.map((packet) => [packet, FROM_COLLABORATOR])
        );
        this.collect(user);
    }

    toLinked(user) {
        for (const [packet, options] of user.toLinked.splice(0))
            if (packet) {
                this.apply(user.linked, [packet], options);
                if (options === FROM_MAIN)
                    this.noteAgreed(user.linked, user.win);
            } else correct({ corrections: options }, user.linked);
    }

    catchUp(user) {
        this.collect(user);
        const state = Y.encodeStateAsUpdate(this.room.get(GLYPH));
        const bytes = this.random() < 0.5 ? compacted(state) : state;
        const missed = this.sent
            .slice(user.cursor)
            .filter(({ by }) => by !== user.name)
            .flatMap(({ message }) => areasOf(message.changes));
        const bringUpToDate = (win) => {
            this.noteValues(win, false);
            use(win);
            win.engine.applyDocumentCatchUp(GLYPH, bytes);
            this.noteValues(win, true);
            this.noteTheirs(win, missed);
        };
        bringUpToDate(user.win);
        if (user.linked) {
            this.toLinked(user);
            bringUpToDate(user.linked);
        }
        this.collect(user);
    }

    /** Closes the user’s windows and opens the font from the room again. */
    async reload(user) {
        this.relay(user);
        this.collect(user);
        // Core rows come back another way; they hold no outlines.
        const isGlyph = ({ documentId }) => documentId === GLYPH;
        const rows = [...user.unacknowledged, ...user.pending].filter(isGlyph);
        const kept = new Set(rows);
        user.pending = user.pending.filter((packet) => !isGlyph(packet));
        this.send(user);
        // Limit: once acknowledged, an edit leaves the log, and a loss after
        // the reload isn’t told.
        for (const packet of this.sent)
            if (packet.by === user.name && !kept.has(packet)) {
                const found = Y.structuresInUpdateV1(packet.update).written;
                for (const { item } of found) {
                    const entry = this.written.get(keyOf(item));
                    if (entry) entry.forgotten = true;
                }
            }
        global.indexedDB = new IDBFactory();
        const closing = this.session(user.win);
        for (const { update, message, documentId } of rows)
            await closing.persistOutgoingUpdate(update, message, documentId);
        closing.disconnect();
        user.win = openWindow(
            `${user.name}-${(this.windowCount += 1)}`,
            this.roomState(),
            this.clientId()
        );
        user.cursor = this.sent.length;
        user.unacknowledged = [];
        const opened = this.session(user.win);
        await opened._replayPendingHttpWal({ includeLiveAdapters: true });
        opened.disconnect();
        user.pending.push(...rows);
        if (user.linked) this.openLinked();
    }

    session(win) {
        use(win);
        const session = new CloudLiveSession({
            assetId: 'asset-1',
            websiteBaseUrl: 'https://editor.example',
            token: 'token',
            roomUrl: 'wss://rooms.example/room/asset-1',
            bridge: win.engine,
            bootstrapMode: 'skip'
        });
        session._pumpHttpPublishQueue = () => {};
        return session;
    }

    edit(win, wanted = null) {
        const station = wanted ? 'M1' : this.pick(['M1', 'M1', 'M1', 'M2']);
        if (!stored(win, station)) return null;
        const name =
            wanted ??
            this.pick([
                ...Object.keys(this.edits),
                'insertNode',
                'moveNode',
                'moveBoth',
                'moveOne',
                'kern',
                'exported',
                'undo',
                'undo',
                'redo',
                'redo'
            ]);
        use(win);
        if (station === 'M2' && this.random() < 0.15) {
            win.engine.beginTransaction('removeDrawing', null, {
                compileChangeSource: 'keyboard-outline',
                compileEditType: null
            });
            const glyph = win.model.findGlyph('A');
            glyph.removeDrawing(
                glyph.drawings.findIndex(({ id }) => id === station)
            );
            win.engine.endTransaction();
            return `removeDrawing ${station}`;
        }
        if (name === 'undo' || name === 'redo') {
            // Outside of a drawing, the last edit of all.
            this.replay(win, name, this.random() < 0.3 ? null : station);
            return name;
        }
        if (name === 'kern' || name === 'exported')
            return this.editFont(win, name, station);
        if (name === 'moveBoth' || name === 'moveOne')
            return this.moveGlyphs(win, name, station);
        if (this.commitsDrawings) return this.commitDrawing(win, station, name);
        const drawing = drawingOf(win, station);
        const paths = drawing.shapes.flatMap((shape) =>
            shape.isPath() ? [shape.asPath()] : []
        );
        const change = this.edits[name](drawing, paths);
        if (!change) return null;
        win.engine.beginTransaction(name, null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: null
        });
        change();
        win.engine.endTransaction();
        return `${name} ${station}`;
    }

    editFont(win, name, station) {
        const { engine } = win;
        const font = engine.captureYDocFontJson();
        const index = font.masters.findIndex(({ id }) => id === station);
        const pair = this.pick(PAIRS);
        const value = Math.floor(this.random() * 200) - 100;
        engine.beginTransaction(name, null, {
            compileChangeSource: 'font-info',
            compileEditType: null
        });
        if (name === 'kern')
            engine.recordChange(
                ['masters', index, 'kerning'],
                pair,
                font.masters[index].kerning[pair],
                value
            );
        else {
            const { exported } = font.glyphs.find(({ name }) => name === 'A');
            engine.recordChange(
                ['glyphs', 'A'],
                'exported',
                exported,
                !exported
            );
        }
        engine.endTransaction();
        return `${name} ${station}`;
    }

    /** One step over one or two glyphs, always at the same places. */
    moveGlyphs(win, label, station) {
        const both = this.random() < 0.5 ? ['A', 'b'] : ['b', 'A'];
        const names = label === 'moveBoth' ? both : [both[0]];
        const x = Math.floor(this.random() * 900);
        if (this.commitsDrawings) {
            const drawings = Object.fromEntries(
                names.map((name) => [name, stored(win, station, name)])
            );
            for (const drawing of Object.values(drawings)) {
                drawing.width = x;
                const outline = drawing.shapes.find(({ nodes }) => nodes);
                if (outline) outline.nodes[0].x = x;
            }
            commitDrawings(win, drawings, station, label);
            return `${label} ${names} ${station} (canvas)`;
        }
        win.engine.beginTransaction(label, null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: null
        });
        for (const name of names) {
            const drawing = drawingOf(win, station, name);
            drawing.width = x;
            const outline = drawing.shapes.find((shape) => shape.isPath());
            if (outline) outline.asPath().nodes[0].x = x;
        }
        win.engine.endTransaction();
        return `${label} ${names} ${station}`;
    }

    /**
     * Undo or redo; null when there was nothing to do, or it was refused.
     * Refused, it changed nothing, and nobody is sent anything.
     */
    replay(win, action, station) {
        use(win);
        const held = () => JSON.stringify(win.engine.captureYDocFontJson());
        const before = held();
        const known = [...this.noteValues(win, false)];
        const [sent, told] = [win.out.length, win.problems.length];
        const args = station ? ['A', station] : [];
        const done = win.engine[action](...args);
        if (!done) {
            expect(held()).toBe(before);
            expect(win.out).toHaveLength(sent);
        } else {
            const user = this.users.find(
                ({ name }) => name === this.userOf(win)
            );
            this.noteCollisions(user, win, win.out.slice(sent));
            const now = values(win);
            const theirs = known.filter(
                ([id, { isTheirs }]) => isTheirs && now.has(id)
            );
            this.keptForOthers += theirs.length;
            expect(theirs.map(([id]) => [id, now.get(id)])).toEqual(
                theirs.map(([id, { value }]) => [id, value])
            );
        }
        for (const [index, problem] of win.problems.slice(told).entries()) {
            expect(problem).toBe('blocked:collaborator-edit');
            const id = win.refusedItems[told + index];
            expect([action, id, this.isInTheWay(win, id)]).toEqual([
                action,
                id,
                true
            ]);
            this.refused += 1;
        }
        return done;
    }

    /** What the canvas does: the whole drawing with the edit in it. */
    commitDrawing(win, station, name) {
        const drawingJson = stored(win, station);
        const paths = drawingJson.shapes.filter(({ nodes }) => nodes);
        const change = this.drawingEdits[name](drawingJson, paths);
        if (!change) return null;
        change();
        const { engine } = win;
        engine.beginTransaction(name, null, {
            compileChangeSource: 'keyboard-outline',
            compileEditType: null
        });
        engine.syncDrawingSnapshotsFromJson(
            [{ glyphName: 'A', layerId: station, drawingJson }],
            name,
            undefined,
            undefined,
            null,
            [{ glyphName: 'A', layerId: station }],
            null,
            'keyboard-outline',
            null
        );
        engine.endTransaction();
        return `${name} ${station} (canvas)`;
    }

    /** The same edits as `edits`, on a drawing’s JSON. */
    get drawingEdits() {
        const number = (limit) => Math.floor(this.random() * limit);
        const straight = (paths) =>
            paths.filter(({ nodes }) =>
                nodes.every(({ nodetype }) => nodetype !== 'OffCurve')
            );
        const line = (x, y) => ({ x, y, nodetype: 'Line', smooth: false });
        const onPath = (paths, change, nodes = 0) => {
            const usable = paths.filter((path) => path.nodes.length > nodes);
            if (!usable.length) return null;
            const path = this.pick(usable);
            const index = number(path.nodes.length);
            const [x, y] = [number(900), number(900)];
            return () => change(path.nodes, index, x, y);
        };
        return {
            moveNode: (_drawing, paths) =>
                onPath(paths, (nodes, index, x) => {
                    nodes[index].x = x;
                }),
            moveAnchor: (drawing) => {
                const x = number(900);
                return () => {
                    drawing.anchors[0].x = x;
                };
            },
            insertNode: (_drawing, paths) =>
                onPath(paths, (nodes, index, x, y) =>
                    nodes.splice(index, 0, line(x, y))
                ),
            removeNode: (_drawing, paths) =>
                onPath(paths, (nodes, index) => nodes.splice(index, 1), 3),
            smooth: (_drawing, paths) =>
                onPath(paths, (nodes, index) => {
                    nodes[index].smooth = !nodes[index].smooth;
                }),
            reverse: (_drawing, paths) =>
                onPath(straight(paths), (nodes) => nodes.reverse()),
            closed: (_drawing, paths) => {
                const path = this.pick(straight(paths));
                return (
                    path &&
                    (() => {
                        path.closed = !path.closed;
                    })
                );
            },
            addContour: (drawing) => {
                const [x, y] = [number(900), number(900)];
                const nodes = [line(x, y), line(x + 50, y), line(x, y + 50)];
                return () => drawing.shapes.push({ closed: true, nodes });
            },
            removeShape: (drawing) => {
                const index = number(drawing.shapes.length);
                return drawing.shapes.length > 1
                    ? () => drawing.shapes.splice(index, 1)
                    : null;
            },
            reorder: (drawing) =>
                drawing.shapes.length > 1
                    ? () => drawing.shapes.splice(1, 0, drawing.shapes.shift())
                    : null
        };
    }

    /**
     * Two people make the same edit, if their drawings are the same; then
     * one of them, who hasn’t seen the other’s, may undo it.
     */
    sameEdit(user, isTakenBack = this.random() < 0.7) {
        const other = this.pick(this.users.filter((one) => one !== user));
        const seed = 1 + Math.floor(this.random() * 2 ** 31);
        const { random } = this;
        const did = [user, other].map((one) => {
            this.random = randomFrom(seed);
            return this.editAsUser(one, one.win);
        });
        this.random = random;
        if (isTakenBack) {
            this.send(user);
            this.receive(other, Infinity);
            const station = did[0]?.includes('M2') ? 'M2' : 'M1';
            if (this.replay(user.win, 'undo', station)) did.push('undo');
            this.note(user, user.win);
            this.collect(user);
        }
        return `same as ${other.name}: ${did.join(', ')}`;
    }

    /** The user’s windows hand each other everything. */
    share(user) {
        this.relay(user);
        this.toLinked(user);
    }

    /**
     * Main has somebody’s edits already; its linked window edits before it
     * hears of them, at times at the same place. Then one of the two undoes
     * that, and one of them does it again.
     */
    editUnaware() {
        const [main, ...others] = this.users;
        const other = this.pick(others);
        this.share(main);
        this.receive(other, Infinity);
        const [theirs, ours] = this.pick([
            [null, null],
            ['moveOne', 'moveBoth'],
            ['moveBoth', 'moveBoth'],
            ['kern', 'kern']
        ]);
        const did = [1, 2].map(() => this.editAsUser(other, other.win, theirs));
        this.send(other);
        this.receive(main, Infinity);
        const own = this.editAsUser(main, main.linked, ours);
        this.relay(main);
        const steps = [
            ...did.map((one) => `${other.name} did ${one}`),
            `linked, unaware, ${own}`,
            ...this.undoAndRedo(main, own)
        ];
        return steps.join('; ');
    }

    /** An edit in one of the user’s windows, undone and redone in any. */
    editAndReplay() {
        const [main] = this.users;
        this.share(main);
        const own = this.editAsUser(main, this.pick([main.win, main.linked]));
        return [own, ...this.undoAndRedo(main, own)].join('; ');
    }

    undoAndRedo(user, edited) {
        if (!edited) return [];
        const station = edited.includes('M2') ? 'M2' : 'M1';
        const done = [];
        for (const action of ['undo', 'redo']) {
            if (this.random() < 0.8) this.share(user);
            const win = this.pick([user.win, user.linked]);
            const target = stored(win, station) ? station : null;
            const isDone = this.notingDeletions(win, () =>
                this.replay(win, action, target)
            );
            this.note(user, win);
            this.collect(user);
            if (isDone) done.push(`${action} in ${win.name}`);
        }
        return done;
    }

    /**
     * As the last thing: everyone has everything, and one of two people who
     * make the same edit takes it back.
     */
    finish() {
        this.settle();
        this.settle();
        const did = this.sameEdit(this.pick(this.users), true);
        this.steps.push(did);
        this.settle();
    }

    /** Who deletes a drawing had seen what it was built on. */
    notingDeletions(win, act) {
        const structures = () => win.engine._docForId(GLYPH).structureEntries();
        const before = structures();
        const done = act();
        const left = structures().map(({ map }) => keyOf(map));
        for (const { map, item } of before)
            if (!left.includes(keyOf(map))) {
                this.deletions += 1;
                for (const key of this.ancestry(item)) {
                    const entry = this.written.get(key);
                    if (entry) entry.deletedKnowingly = true;
                }
            }
        return done;
    }

    /** An edit, and what the checks need to know of it. */
    editAsUser(user, win, wanted = null) {
        const sent = win.out.length;
        const did = this.notingDeletions(win, () => this.edit(win, wanted));
        this.noteValues(win, false);
        this.noteItems(user, win);
        this.noteCollisions(user, win, win.out.slice(sent));
        this.note(user, win);
        // The window relays its edits in the order it made them.
        if (win === user.win) this.collect(user);
        return did;
    }

    get edits() {
        const number = (limit) => Math.floor(this.random() * limit);
        const onPath = (paths, change, nodes = 0) => {
            const usable = paths.filter((path) => path.nodes.length > nodes);
            if (!usable.length) return null;
            const path = this.pick(usable);
            const index = number(path.nodes.length);
            const [x, y] = [number(900), number(900)];
            return () => change(path, index, x, y);
        };
        return {
            moveNode: (_drawing, paths) =>
                onPath(paths, (path, index, x) => {
                    path.nodes[index].x = x;
                }),
            moveAnchor: (drawing) => {
                const x = number(900);
                return () => {
                    drawing.anchors[0].x = x;
                };
            },
            insertNode: (_drawing, paths) =>
                onPath(paths, (path, index, x, y) =>
                    path.insertNode(index, x, y, 'Line')
                ),
            removeNode: (_drawing, paths) =>
                onPath(paths, (path, index) => path.removeNode(index), 3),
            smooth: (_drawing, paths) =>
                onPath(paths, (path, index) => {
                    path.nodes[index].smooth = !path.nodes[index].smooth;
                }),
            reverse: (_drawing, paths) =>
                onPath(paths, (path) => path._reverseDirection()),
            closed: (_drawing, paths) => {
                const path = this.pick(
                    paths.filter(({ nodes }) =>
                        nodes.every(({ nodetype }) => nodetype !== 'OffCurve')
                    )
                );
                return (
                    path &&
                    (() => {
                        path.closed = !path.closed;
                    })
                );
            },
            addContour: (drawing) => {
                const [x, y] = [number(900), number(900)];
                return () => {
                    const added = drawing.addPath(true);
                    added.appendNode(x, y);
                    added.appendNode(x + 50, y);
                    added.appendNode(x, y + 50);
                };
            },
            removeShape: (drawing) => {
                const index = number(drawing.shapes.length);
                return drawing.shapes.length > 1
                    ? () => drawing.removeShape(index)
                    : null;
            },
            reorder: (drawing) =>
                drawing.shapes.length > 1
                    ? () => drawing.moveShapes([0], 'forward')
                    : null
        };
    }

    async step() {
        const user = this.pick(this.users);
        const dice = this.random();
        let did;
        if (dice < 0.43) {
            const win =
                user.linked && this.random() < 0.5 ? user.linked : user.win;
            did = this.editAsUser(user, win);
            if (win === user.linked) did += ' (linked)';
        } else if (dice < 0.5) {
            did = this.sameEdit(user);
        } else if (dice < 0.62) {
            this.send(user);
            did = 'send';
        } else if (dice < 0.8) {
            this.receive(user);
            did = 'receive';
        } else if (dice < 0.9 && user.linked) {
            if (this.random() < 0.5) {
                this.relay(user);
                did = 'relay';
            } else {
                this.toLinked(user);
                did = 'toLinked';
            }
        } else if (dice < 0.95) {
            this.catchUp(user);
            did = 'catch-up';
        } else if (dice < 0.965) {
            await this.reload(user);
            did = 'reload';
        } else if (dice < 0.98) did = this.editAndReplay();
        else did = this.editUnaware();
        this.steps.push(`${user.name}: ${did}`);
    }

    /** Everyone gets everything. */
    settle() {
        for (const user of this.users) this.relay(user);
        for (const user of this.users) this.send(user);
        for (const user of this.users) {
            this.receive(user, Infinity);
            if (user.linked) this.toLinked(user);
        }
    }

    /** The entries `item` builds on, by what their writers wrote over. */
    ancestry(item) {
        const found = new Set();
        for (let at = item; at; at = this.written.get(keyOf(at))?.base)
            found.add(keyOf(at));
        return found;
    }

    /** Checked while the window that tells still holds what it judged by. */
    onLost(report) {
        const user = report.windowId.startsWith('linked')
            ? 'main'
            : report.windowId.split('-')[0];
        const doc = window.patchSyncEngine._docForId(GLYPH);
        const current = doc
            .structureEntries()
            .find(({ drawing }) => drawing === report.drawingId);
        const entry = this.written.get(keyOf(report.item));
        expect(entry.user).toBe(user);
        if (current && !report.cause.startsWith('drawing-')) {
            const kept = this.ancestry(current.item);
            expect(kept).not.toContain(keyOf(report.item));
            const common = this.written.get(
                [...this.ancestry(report.item)].find((key) => kept.has(key))
            );
            // Limit: a window that was opened later may not know what the
            // drawing was before.
            const wasOpen = /-(0|1)$/.test(window.patchSyncEngine.windowId);
            if (common && wasOpen)
                expect(content(entry.structure)).not.toBe(
                    content(common.structure)
                );
        }
        // Limit: after a reload, the room’s state doesn’t tell whether who
        // deleted the drawing had seen the edit; the author is told then.
        if (
            report.cause.startsWith('drawing-') &&
            this.deletions === 1 &&
            report.windowId === window.patchSyncEngine.windowId
        )
            expect(entry.deletedKnowingly).toBeUndefined();
        // Told although the drawing shows it all the same?
        if (current && !report.cause.startsWith('drawing-'))
            expect(
                content(this.written.get(keyOf(current.item)).structure)
            ).not.toBe(content(entry.structure));
        this.told.push({ user, lost: report.lost });
    }

    check() {
        const room = this.room.get(GLYPH);
        const states = [
            ...this.users.map(({ win }) => win),
            this.users[0].linked
        ];
        for (const win of states) {
            for (const station of ['M1', 'M2'])
                expect(stored(win, station)).toEqual(
                    stored(states[0], station)
                );
            expect([...values(win)]).toEqual([...values(states[0])]);
        }
        const kept = new Set(
            room
                .structureEntries()
                .flatMap(({ item }) => [...this.ancestry(item)])
        );
        const silent = [];
        for (const [key, entry] of this.written) {
            if (kept.has(key) || entry.forgotten || entry.deletedKnowingly)
                continue;
            const isTold = [...this.told, ...this.suppressed].some(
                ({ user, lost }) =>
                    (user ?? entry.user) === entry.user &&
                    inRanges(entry.item, lost)
            );
            if (!isTold) silent.push({ key, user: entry.user });
        }
        expect(silent).toEqual([]);
        this.checkTwins(room);
    }

    /**
     * An edit that another did as well is lost once somebody takes that one
     * back. Its author must know, by a notice or by doing it themselves.
     */
    checkTwins(room) {
        const silent = [];
        for (const [key, twin] of this.twins) {
            const { base, drawing, standIn } = twin;
            // Whoever deleted the drawing with the twin in it knew the result.
            const isDeletedKnowingly =
                this.written.get(standIn).deletedKnowingly;
            const entry = this.written.get(key);
            const current = room
                .structureEntries()
                .find((one) => one.drawing === drawing);
            if (!current || !base || entry.forgotten || isDeletedKnowingly)
                continue;
            const now = this.written.get(keyOf(current.item));
            if (content(now.structure) !== content(base)) continue;
            const isTold = this.told.some(
                ({ user, lost }) =>
                    user === entry.user && inRanges(entry.item, lost)
            );
            // The author went on from the drawing as it was then: that edit
            // stands for this one, and `check` asks after it.
            const wentOn = [...this.written.values()].some(
                (one) =>
                    one.user === entry.user &&
                    this.ancestry(one.item).has(standIn)
            );
            if (!isTold && !wentOn) silent.push({ key, user: entry.user });
        }
        expect(silent).toEqual([]);
    }

    /** A loss that is not told must have changed nothing. */
    onSuppressed({ item, reason, lost, common, drawing }) {
        const own = this.written.get(item);
        if (reason === 'nothing-changed') {
            const base = this.written.get(keyOf(common));
            if (base)
                expect(content(own.structure)).toBe(content(base.structure));
        } else if (reason === 'already-removed') {
            const doc = window.patchSyncEngine._docForId(GLYPH);
            const current = doc
                .structureEntries()
                .find((entry) => entry.drawing === drawing);
            const shapesOf = (key) =>
                JSON.parse(this.written.get(key).structure).shapes;
            const now = shapesOf(keyOf(current.item)).map(({ id }) => id);
            const removals = [...this.ancestry(own.item)].filter((key) => {
                const entry = this.written.get(key);
                if (!entry) return false;
                // Its author has been told of it already, by another notice.
                const isTold = this.told.some(
                    ({ user, lost: before }) =>
                        user === own.user && inRanges(entry.item, before)
                );
                return (
                    entry.user === own.user &&
                    !entry.forgotten &&
                    !isTold &&
                    inRanges(entry.item, lost)
                );
            });
            expect(removals).toContain(item);
            for (const key of removals) {
                const before = shapesOf(keyOf(this.written.get(key).base));
                const after = shapesOf(key);
                const left = after.map(({ id }) => id);
                expect(before.filter(({ id }) => left.includes(id))).toEqual(
                    after
                );
                for (const { id } of before)
                    if (!left.includes(id)) expect(now).not.toContain(id);
            }
        } else if (reason === 'seen-by-deleter') {
            // Limit: the room’s state doesn’t tell an edit that came after
            // the deletion from one the deleter had seen. Or they had seen
            // its twin, which did the same.
            const twin = this.twins.get(item);
            const known = [own, twin && this.written.get(twin.standIn)];
            expect(
                known.some(
                    (entry) => entry?.deletedKnowingly || entry?.isInRoom
                )
            ).toBe(true);
        } else {
            expect(reason).toBe('same-result');
            const doc = window.patchSyncEngine._docForId(GLYPH);
            const current = doc
                .getMap('glyph')
                .get('layers')
                .get(drawing)
                .get('geometryTopology');
            // The author may have seen others’ edits on top of theirs.
            const seen = [...this.written.values()].filter((entry) =>
                this.ancestry(entry.item).has(item)
            );
            expect(
                seen.map(({ structure }) => drawn(structure))
            ).toContainEqual(drawn(current));
            this.twins.set(item, {
                drawing,
                standIn: keyOf(
                    doc
                        .structureEntries()
                        .find((entry) => entry.drawing === drawing).item
                ),
                base: common && this.written.get(keyOf(common))?.structure
            });
        }
        this.suppressed.push({ user: own.user, lost });
    }
}

const seeds = Array.from({ length: SEEDS }, (_, index) => FIRST + index);
const originalIndexedDb = global.indexedDB;
afterEach(() => {
    delete window.__collabTrace;
    closeWindows();
    global.indexedDB = originalIndexedDb;
    jest.restoreAllMocks();
});

let toldInAll = 0;
let refusedInAll = 0;
let keptForOthersInAll = 0;
let twinsInAll = 0;
let twinsTold = 0;
test.each(
    seeds.flatMap((seed) => [
        [seed, 'the model'],
        [seed, 'the canvas']
    ])
)('sequence %i through %s', async (seed, way) => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const sequence = new Sequence(seed, way === 'the canvas');
    const problems = [];
    window.__collabTrace = {
        enabled: true,
        entries: {
            length: 0,
            push: ({ kind, detail }) => {
                if (kind !== 'structural-edit-loss-suppressed') return;
                try {
                    sequence.onSuppressed(detail);
                } catch (error) {
                    problems.push(error);
                }
            }
        }
    };
    const onLost = ({ detail }) => {
        try {
            sequence.onLost(detail);
        } catch (error) {
            problems.push(error);
        }
    };
    window.addEventListener('structural-edit-lost', onLost);
    try {
        for (let step = 0; step < STEPS; step += 1) await sequence.step();
        sequence.finish();
        if (problems.length) throw problems[0];
        sequence.check();
        toldInAll += sequence.told.length;
        refusedInAll += sequence.refused;
        keptForOthersInAll += sequence.keptForOthers;
        twinsInAll += sequence.twins.size;
        for (const key of sequence.twins.keys())
            if (
                sequence.told.some(({ lost }) =>
                    inRanges(sequence.written.get(key).item, lost)
                )
            )
                twinsTold += 1;
    } catch (error) {
        error.message = `seed ${seed} through ${way} after\n${sequence.steps.join('\n')}\n${error.message}`;
        throw error;
    } finally {
        window.removeEventListener('structural-edit-lost', onLost);
    }
});

/** Refusing is for others’ edits: alone, everything can be taken back. */
test.each(
    seeds.flatMap((seed) => [
        [seed, 'the model'],
        [seed, 'the canvas']
    ])
)('one person alone undoes sequence %i through %s', (seed, way) => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const sequence = new Sequence(seed, way === 'the canvas');
    const [user] = sequence.users;
    const drawings = () => [
        ...['M1', 'M2'].map((id) => stored(user.win, id)),
        Object.fromEntries(values(user.win))
    ];
    const share = () => sequence.share(user);
    const start = drawings();
    for (let step = 0; step < 12; step += 1) {
        const win = sequence.pick([user.win, user.linked]);
        sequence.steps.push(sequence.editAsUser(user, win));
        share();
    }
    const end = drawings();
    const all = (action) => {
        for (let count = 0; count < 40; count += 1) {
            const win = sequence.pick([user.win, user.linked]);
            const done = ['M1', 'M2', null].some((id) =>
                sequence.replay(win, action, id)
            );
            share();
            if (!done) return;
        }
    };
    const { steps } = sequence;
    all('undo');
    expect({ steps, drawings: drawings() }).toEqual({ steps, drawings: start });
    all('redo');
    // Edits undone in between come back with the others. And a deleted
    // drawing’s redo can wait for the other drawing’s, and that for it.
    if (!steps.some((step) => step === 'undo' || /^removeD/.test(step)))
        expect(drawings()).toEqual(end);
    expect(sequence.refused).toBe(0);
});

test('the sequences do lose edits', () => {
    // Forty of them lose far more; a single one may lose none.
    if (SEEDS < 40) return;
    expect(toldInAll).toBeGreaterThan(2 * SEEDS);
    expect(twinsInAll).toBeGreaterThan(SEEDS / 2);
    expect(twinsTold).toBeGreaterThan(5);
    expect(refusedInAll).toBeGreaterThan(SEEDS);
    expect(keptForOthersInAll).toBeGreaterThan(SEEDS);
});
