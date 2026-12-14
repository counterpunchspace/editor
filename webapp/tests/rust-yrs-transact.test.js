const Y = require('yjs');

describe('CT-2: RustYrsDoc.transact lazy beforeState and update emission', () => {
    test('transact skips eager encodeStateVector when only update listener is registered and still emits update', () => {
        const doc = new Y.Doc();
        const map = doc.getMap('root');
        map.set('seed', 1);

        const updates = [];
        doc.on('update', (update, origin) => {
            updates.push({ update, origin });
        });

        const encodeSpy = jest.spyOn(doc, 'encodeStateVector');
        try {
            doc.transact(() => {
                map.set('a', 42);
            }, 'local-edit');

            expect(encodeSpy).not.toHaveBeenCalled();
            expect(updates).toHaveLength(1);
            expect(updates[0].origin).toBe('local-edit');
            expect(updates[0].update.byteLength).toBeGreaterThan(2);
        } finally {
            encodeSpy.mockRestore();
            doc.destroy();
        }
    });

    test('lazy tr.beforeState getter returns exact pre-transaction state vector Map and memoizes', () => {
        const doc = new Y.Doc();
        const map = doc.getMap('root');
        map.set('k1', 'v1');
        map.set('k2', 'v2');

        const expectedBefore = Y.decodeStateVector(Y.encodeStateVector(doc));
        let seenBefore1 = null;
        let seenBefore2 = null;
        let afterEvents = 0;

        doc.on('afterTransaction', () => {
            afterEvents += 1;
        });

        try {
            doc.transact((tr) => {
                map.set('k3', 'v3');
                seenBefore1 = tr.beforeState;
                seenBefore2 = tr.beforeState;
            }, 'check-before');

            expect(afterEvents).toBe(1);
            expect(seenBefore1).toBeInstanceOf(Map);
            expect(seenBefore2).toBe(seenBefore1);
            expect(Array.from(seenBefore1.entries())).toEqual(
                Array.from(expectedBefore.entries())
            );
            // Post-transaction state vector must have advanced past beforeState.
            const afterSv = Y.decodeStateVector(Y.encodeStateVector(doc));
            expect(afterSv.get(doc.clientID)).toBeGreaterThan(
                seenBefore1.get(doc.clientID) ?? 0
            );
        } finally {
            doc.destroy();
        }
    });
});
