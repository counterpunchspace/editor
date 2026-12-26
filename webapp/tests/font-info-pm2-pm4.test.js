/**
 * Focused regression tests for FontInfo (PM-2 + PM-4):
 * - PM-2: calling readLocation() / clicking Inspect in promptForNewStationLocation
 *   must not duplicate `#fontinfo-master-location-name` rows.
 * - PM-4: addAxis onInspect must balance beginLoadingCursor() and endLoadingCursor() 1:1.
 */

jest.mock('../js/loading-cursor', () => ({
    beginLoadingCursor: jest.fn(),
    endLoadingCursor: jest.fn()
}));

jest.mock('../js/add-axis-dialog', () => ({
    openAddAxisDialog: jest.fn()
}));

jest.mock('../js/ui/font-diff-panel/font-diff-panel', () => ({
    openFontDiffPanel: jest.fn()
}));

jest.mock('../js/font-diff/font-diff-model', () => ({
    computeFontDiff: jest.fn(() => ({ isEmpty: false, operations: [] })),
    resolveDrawingShapesOnDemand: jest.fn()
}));

jest.mock('../js/rust-doc-store', () => {
    const actual = jest.requireActual('../js/rust-doc-store');
    return {
        ...actual,
        copyRustDoc: jest.fn(() => 55),
        closeRustDoc: jest.fn(),
        retainRustDocHandle: jest.fn(() => ({})),
        runRustAddStation: jest.fn(() => ({ stationId: 'S2' })),
        runRustAddAxis: jest.fn(() => ({ axisTag: 'wdth' }))
    };
});

const {
    beginLoadingCursor,
    endLoadingCursor
} = require('../js/loading-cursor');
const { openAddAxisDialog } = require('../js/add-axis-dialog');
const {
    openFontDiffPanel
} = require('../js/ui/font-diff-panel/font-diff-panel');
const { fontInfoManager } = require('../js/font-info');

describe('FontInfo PM-2 & PM-4 regressions', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        document.body.innerHTML = '';
        window.fontManager = {
            hydrateAllLocalGlyphs: jest.fn(async () => {})
        };
    });

    afterEach(() => {
        delete window.currentFontModel;
        delete window.fontManager;
        document.body.innerHTML = '';
    });

    test('PM-2: clicking Inspect in promptForNewStationLocation does not duplicate #fontinfo-master-location-name', async () => {
        const font = {
            docHandle: 10,
            axes: [{ tag: 'wght', name: { dflt: 'Weight' }, default: 400 }],
            stations: [{ id: 'S1', location: { wght: 400 } }],
            getStationTopologyGate: () => ({ allowed: true }),
            buildStationRecordForAdd: jest.fn(() => ({
                id: 'S2',
                name: { dflt: 'Station 2' },
                location: { wght: 400 }
            }))
        };
        window.currentFontModel = font;

        openFontDiffPanel.mockImplementation(({ onClose }) => {
            onClose?.();
        });

        const fontInfo = Object.create(Object.getPrototypeOf(fontInfoManager));
        fontInfo.selectedStationIndex = 0;
        fontInfo.getDefaultNewStationLocation = () => ({ wght: 400 });
        fontInfo.getStationTopologyGate = () => ({ allowed: true });

        const promptPromise = fontInfo.promptForNewStationLocation();

        expect(
            document.querySelectorAll('#fontinfo-master-location-name').length
        ).toBe(1);

        const inspectBtn = document.querySelector(
            '.fontinfo-station-location-inspect'
        );
        expect(inspectBtn).not.toBeNull();
        inspectBtn.click();
        await new Promise((r) => setTimeout(r, 10));

        expect(
            document.querySelectorAll('#fontinfo-master-location-name').length
        ).toBe(1);

        // Clicking Create also calls readLocation() and must still not duplicate.
        const createBtn = document.querySelector(
            '.fontinfo-station-location-create'
        );
        createBtn.click();
        const result = await promptPromise;

        expect(result).toEqual({
            location: { wght: 400 },
            name: 'Station 2'
        });
    });

    test('PM-4: addAxis onInspect balances beginLoadingCursor and endLoadingCursor 1:1', async () => {
        const font = {
            docHandle: 10,
            axes: [{ tag: 'wght', name: { dflt: 'Weight' }, default: 400 }],
            stations: [{ id: 'S1', location: { wght: 400 } }],
            instances: [],
            getStationTopologyGate: () => ({ allowed: true })
        };
        window.currentFontModel = font;

        openFontDiffPanel.mockImplementation(({ onClose }) => {
            onClose?.();
        });

        openAddAxisDialog.mockImplementation(async ({ onInspect }) => {
            const decision = await onInspect('axis-only', {
                tag: 'wdth',
                name: 'Width',
                existingAt: 100,
                axisRecord: () => ({ tag: 'wdth', default: 100 })
            });
            expect(decision).toBe('close');
            return { kind: 'cancel' };
        });

        const fontInfo = Object.create(Object.getPrototypeOf(fontInfoManager));
        fontInfo.buildAxisDialogFont = () => ({ axes: [], stations: [] });
        fontInfo.getStationTopologyGate = () => ({ allowed: true });
        fontInfo.createStationTopologyBlockedNotice = () => '';

        await fontInfo.addAxisRecord();

        expect(beginLoadingCursor).toHaveBeenCalledTimes(1);
        expect(endLoadingCursor).toHaveBeenCalledTimes(1);
    });
});
