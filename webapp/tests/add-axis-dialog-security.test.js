/**
 * @jest-environment jsdom
 *
 * Cycle 86 AP-1 (P1 Security):
 *  - Escapes station.id in Add Axis dialog grid and userspace-map innerHTML
 *    attributes so malicious station IDs cannot inject HTML/XSS.
 *  - Escapes attribute selectors when querying grid/map controls so station
 *    IDs containing quotes or backslashes do not crash render().
 *  - Parses `<stationId>:<side>` and `cell:<stationId>:<side>` using
 *    lastIndexOf(':') so station IDs containing colons are not truncated.
 */

async function flushMicrotasks(turns = 8) {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

describe('Cycle 86 AP-1: AddAxisDialog escapes station IDs and handles special characters', () => {
    let originalRaf;

    beforeEach(() => {
        document.body.innerHTML = '';
        delete window.__xssTriggered;
        originalRaf = window.requestAnimationFrame;
        window.requestAnimationFrame = (cb) => {
            cb(0);
            return 1;
        };
    });

    afterEach(() => {
        window.requestAnimationFrame = originalRaf;
        delete window.__xssTriggered;
        document.body.innerHTML = '';
    });

    function sampleFont(masters) {
        return {
            axes: [],
            masters,
            defaultStationId: masters[0]?.id ?? '',
            glyphCount: 10,
            braceGlyphCount: 0,
            freeDrawingCount: 0,
            instanceCount: 0
        };
    }

    test('does not inject HTML elements or throw when station.id contains XSS payload', async () => {
        const { openAddAxisDialog } = require('../js/add-axis-dialog');
        const maliciousId = '"><img src=x onerror="window.__xssTriggered=1">';

        const promise = openAddAxisDialog({
            font: sampleFont([
                { id: maliciousId, name: 'Regular', location: {} }
            ])
        });
        await flushMicrotasks();

        const overlay = document.querySelector('.add-axis-overlay');
        expect(overlay).toBeTruthy();
        expect(overlay.querySelector('img')).toBeNull();
        expect(window.__xssTriggered).toBeUndefined();

        // Trigger a custom cell value so step 3 renders a `cell:<stationId>:<side>` map row.
        const valInput = overlay.querySelector('.add-axis-num[data-val]');
        expect(valInput).toBeTruthy();
        expect(valInput.dataset.val).toBe(`${maliciousId}:max`);

        valInput.value = '750';
        valInput.dispatchEvent(new Event('input', { bubbles: true }));
        valInput.dispatchEvent(new Event('change', { bubbles: true }));

        expect(overlay.querySelector('img')).toBeNull();
        const mapInput = overlay.querySelector('input[data-mapu^="cell:"]');
        expect(mapInput).toBeTruthy();
        expect(mapInput.dataset.mapu).toBe(`cell:${maliciousId}:max`);

        overlay.querySelector('[data-role="cancel"]').click();
        const result = await promise;
        expect(result.kind).toBe('cancel');
    });

    test('handles station.id containing colons, quotes, and backslashes across grid edits, reset, and userspace map', async () => {
        const { openAddAxisDialog } = require('../js/add-axis-dialog');
        const trickyId = 'urn:station:"bold"\\1';

        const promise = openAddAxisDialog({
            font: sampleFont([{ id: trickyId, name: 'Regular', location: {} }])
        });
        await flushMicrotasks();

        const overlay = document.querySelector('.add-axis-overlay');
        expect(overlay).toBeTruthy();

        // Edit the cell value on the grid.
        const valInput = overlay.querySelector('.add-axis-num[data-val]');
        expect(valInput).toBeTruthy();
        expect(valInput.dataset.val).toBe(`${trickyId}:max`);
        valInput.value = '650';
        valInput.dispatchEvent(new Event('input', { bubbles: true }));
        valInput.dispatchEvent(new Event('change', { bubbles: true }));

        // Edit the cell name on the grid.
        const nameInput = overlay.querySelector('input[data-name]');
        expect(nameInput).toBeTruthy();
        nameInput.value = 'SemiBold';
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        nameInput.dispatchEvent(new Event('change', { bubbles: true }));

        // Enable separate userspace values and edit the cell's map row.
        const separateCheckbox = overlay.querySelector(
            '[data-role="opt-separate"]'
        );
        separateCheckbox.checked = true;
        separateCheckbox.dispatchEvent(new Event('change', { bubbles: true }));

        const mapInput = overlay.querySelector('input[data-mapu^="cell:"]');
        expect(mapInput).toBeTruthy();
        expect(mapInput.dataset.mapu).toBe(`cell:${trickyId}:max`);
        mapInput.value = '600';
        mapInput.dispatchEvent(new Event('input', { bubbles: true }));
        mapInput.dispatchEvent(new Event('change', { bubbles: true }));

        // Commit and verify the model captured all edits for trickyId.
        overlay.querySelector('[data-role="commit"]').click();
        const result = await promise;
        expect(result.kind).toBe('with-stations');
        const cell = result.model.cell(trickyId, 'max');
        expect(cell.value).toBe(650);
        expect(cell.name).toBe('SemiBold');
        expect(cell.user).toBe(600);
    });

    test('resets a cell whose station.id contains colons', async () => {
        const { openAddAxisDialog } = require('../js/add-axis-dialog');
        const colonId = 'ns:master:1';

        const promise = openAddAxisDialog({
            font: sampleFont([{ id: colonId, name: 'Regular', location: {} }])
        });
        await flushMicrotasks();

        const overlay = document.querySelector('.add-axis-overlay');
        const valInput = overlay.querySelector('.add-axis-num[data-val]');
        valInput.value = '820';
        valInput.dispatchEvent(new Event('input', { bubbles: true }));
        valInput.dispatchEvent(new Event('change', { bubbles: true }));

        const resetBtn = overlay.querySelector('button[data-reset]');
        expect(resetBtn).toBeTruthy();
        expect(resetBtn.hidden).toBe(false);
        resetBtn.click();

        overlay.querySelector('[data-role="commit"]').click();
        const result = await promise;
        expect(result.kind).toBe('with-stations');
        expect(result.model.cell(colonId, 'max').value).toBeNull();
    });
});
