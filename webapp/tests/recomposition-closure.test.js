const {
    deriveEditKindsFromChangeLogEntries,
    deriveEditKindsFromOperations
} = require('../js/recomposition-closure');

describe('deriveEditKindsFromOperations / deriveEditKindsFromChangeLogEntries', () => {
    test('recognizes keyed drawing child maps (nodePositionsById, shapeDataById, shapeOrder, anchorsById, anchorOrder)', () => {
        expect([
            ...deriveEditKindsFromChangeLogEntries([
                {
                    path: 'glyphs.o:layers.M1:nodePositionsById.n1',
                    compileEditType: null
                }
            ])
        ]).toEqual(['outline']);

        expect([
            ...deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'o', 'layers', 'M1', 'shapeDataById', 's1']
                }
            ])
        ]).toEqual(['outline', 'component']);

        expect([
            ...deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'o', 'layers', 'M1', 'shapeOrder', 0]
                }
            ])
        ]).toEqual(['outline', 'component']);

        expect([
            ...deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'o', 'layers', 'M1', 'anchorsById', 'a1']
                }
            ])
        ]).toEqual(['anchor']);

        expect([
            ...deriveEditKindsFromOperations([
                {
                    path: ['glyphs', 'o', 'layers', 'M1', 'anchorOrder', 0]
                }
            ])
        ]).toEqual(['anchor']);
    });
});
