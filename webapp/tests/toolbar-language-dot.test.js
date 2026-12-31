/** The missing-languages report may not run between an edit and its paint. */
jest.mock('../js/run-python-script-dialog', () => ({
    getLastRunPythonScript: () => null
}));
jest.mock('../js/manage-languages-dialog', () => ({
    getMissingLanguageReport: () => ({ needsAttention: false }),
    onMissingLanguageReport: jest.fn(),
    refreshLanguageNotifications: jest.fn(async () => undefined)
}));

test('edits refresh the language dot once, after editing pauses', () => {
    document.body.innerHTML = '<button id="toolbar-font-menu-btn"></button>';
    const {
        refreshLanguageNotifications: refresh
    } = require('../js/manage-languages-dialog');
    require('../js/toolbar-menus');
    document.dispatchEvent(new Event('DOMContentLoaded'));
    jest.useFakeTimers();
    try {
        refresh.mockClear();
        for (let i = 0; i < 5; i++) {
            window.dispatchEvent(new CustomEvent('glyphChanged'));
            jest.advanceTimersByTime(100);
        }
        expect(refresh).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1000);
        expect(refresh).toHaveBeenCalledTimes(1);

        // Another font shows its dot at once.
        window.dispatchEvent(new CustomEvent('fontReady'));
        expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
        jest.useRealTimers();
    }
});
