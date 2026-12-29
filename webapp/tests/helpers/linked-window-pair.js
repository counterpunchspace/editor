const { WindowSync } = require('../../js/window-sync');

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

module.exports = { makeWindowPair };
