const { deserialize, serialize } = require('v8');
const { WindowSync, parseWindowSyncMessage } = require('../../js/window-sync');

/**
 * A main and a linked window’s WindowSync on one channel. `edit()` makes an
 * edit in the linked window; `onMainEdit` runs when main has it.
 */
function makeWindowPair({
    onMainEdit = () => {},
    channel = 'window-pair',
    mainBridge = {}
} = {}) {
    let sendUpdate;
    const main = new WindowSync(
        {
            windowId: 'main',
            onLocalUpdate: () => {},
            applyRemoteUpdate: onMainEdit,
            ...mainBridge
        },
        channel
    );
    const linked = new WindowSync(
        { windowId: 'linked', onLocalUpdate: (send) => (sendUpdate = send) },
        channel
    );
    // The two share one `window.windowRole` here. Knowing a peer, the linked
    // one sends its edits even while that says “main”.
    linked._peers.add('main');
    return {
        main,
        linked,
        edit: (documentId = 'font-core') =>
            sendUpdate(new Uint8Array([0, 0]), null, [], documentId),
        destroy() {
            main.destroy();
            linked.destroy();
        }
    };
}

/**
 * Two real engines of one person joined by their windows’ WindowSync.
 * `post(sender, deliver)` gets each message as the channel would carry it.
 */
function joinWindows(mainEngine, linkedEngine, post) {
    const savedRole = window.windowRole;
    const join = (engine) => new WindowSync(engine, 'joined-windows');
    const main = join(mainEngine);
    const linked = join(linkedEngine);
    // Both run in this one page; each asks what it is while it takes a message.
    const takes = (sync, isMain) => {
        const apply = sync._applyInboundYjsMessages.bind(sync);
        sync._applyInboundYjsMessages = (...args) => {
            window.windowRole = {
                ...savedRole,
                getRoleLabel: () => (isMain ? 'main' : 'linked'),
                isMainWindow: () => isMain,
                isLinkedWindow: () => !isMain
            };
            try {
                return apply(...args);
            } finally {
                window.windowRole = savedRole;
            }
        };
    };
    takes(main, true);
    takes(linked, false);
    const wire = (from, to, sender) => {
        from._channel.close();
        from._channel = {
            close() {},
            postMessage(message) {
                const carried = deserialize(serialize(message));
                post(sender, () =>
                    to._handleMessage(parseWindowSyncMessage(carried))
                );
            }
        };
        from._peers.add(to._bridge.windowId);
    };
    wire(main, linked, 'main');
    wire(linked, main, 'linked');
    return () => {
        main.destroy();
        linked.destroy();
        window.windowRole = savedRole;
    };
}

module.exports = { joinWindows, makeWindowPair };
