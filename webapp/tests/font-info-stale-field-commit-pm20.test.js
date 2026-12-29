/**
 * PM-20: a Font info field commits only what the user typed, to the record it
 * was rendered for, however the font changed while the field had focus.
 */
jest.mock('tippy.js', () =>
    jest.fn(() => ({
        popper: global.document.createElement('div'),
        state: { isVisible: false },
        setContent: jest.fn(),
        setProps: jest.fn(),
        show: jest.fn(),
        hide: jest.fn(),
        destroy: jest.fn()
    }))
);

const { fontInfoManager: manager } = require('../js/font-info');
const { AxisMapEditor } = require('../js/axis-map-editor');
const {
    commitPendingEditsNow,
    flushPendingEdits
} = require('../js/pending-edits');

const station = (id, ascender) => ({
    id,
    name: { dflt: id },
    location: { wght: ascender },
    metrics: { ascender }
});
const axis = (tag) => ({
    name: { dflt: tag },
    tag,
    min: 100,
    default: 400,
    max: 900
});
let font;

function open(tab, selected = 0) {
    manager.selectedStationIndex = selected;
    manager.selectedStationIndices = new Set([selected]);
    manager.selectedInstanceIndex = selected;
    manager.selectedInstanceIndices = new Set([selected]);
    manager.selectedAxisIndex = selected;
    manager.selectedAxisIndices = new Set([selected]);
    manager.setAllTabsSyncState('unloaded');
    manager.switchTab(tab);
    jest.runOnlyPendingTimers();
}
const field = (name, attribute = 'data-font-field') => {
    const el = document.querySelector(`[${attribute}="${name}"]`);
    return el.querySelector('.localized-string-input');
};
/** Focus a field, let a collaborator edit, then leave the field. */
function editDuring(input, remoteEdit, typed) {
    input.focus();
    expect(document.activeElement).toBe(input);
    if (typed !== undefined) input.value = typed;
    remoteEdit();
    window.dispatchEvent(new CustomEvent('fontModelSync'));
    jest.runOnlyPendingTimers();
    input.blur();
    jest.runOnlyPendingTimers();
}

describe('PM-20 Font info field commits', () => {
    beforeAll(() => {
        jest.useFakeTimers();
        document.body.innerHTML = `<div id="view-fontinfo" class="view">
            <div class="view-title-bar"><div class="view-title-right">
            <div id="fontinfo-search-control"><input id="fontinfo-search-input" /></div>
            </div></div><div class="view-content"></div></div>`;
        manager.init();
        jest.runOnlyPendingTimers();
    });
    beforeEach(() => {
        window.fontManager = { currentFont: { markDirty: jest.fn() } };
        font = {
            upm: 1000,
            version: [1, 2],
            date: new Date('2024-01-02T03:04:56Z'),
            note: 'Old',
            names: { family_name: { dflt: 'A' } },
            features: { features: [] },
            custom_ot_values: { os2_vendor_id: 'OLD', os2_fs_selection: 1 },
            axes: [axis('wght'), axis('wdth')],
            stations: [
                station('M0', 700),
                station('M1', 750),
                station('M2', 800)
            ],
            instances: ['I0', 'I1', 'I2'].map((id) => ({
                id,
                name: { dflt: id },
                location: { wght: 400 },
                linked_style: id
            }))
        };
        window.currentFontModel = font;
    });
    afterAll(() => {
        jest.useRealTimers();
        manager.destroy();
        delete window.currentFontModel;
        delete window.fontManager;
        document.body.innerHTML = '';
    });

    test.each([
        ['note', () => (font.note = 'Remote'), () => font.note, 'Remote'],
        ['upm', () => (font.upm = 2000), () => font.upm, 2000],
        ['version', () => (font.version = [3, 4]), () => font.version, [3, 4]]
    ])('leaving an untouched %s keeps the remote value', (...args) => {
        const [name, remote, read, expected] = args;
        open('general');
        const calls = window.fontManager.currentFont.markDirty;
        editDuring(field(name), remote, undefined);
        expect(read()).toEqual(expected);
        expect(calls).not.toHaveBeenCalled();
        // The remote value the focused field held back shows afterwards.
        expect(field(name).value).toBe(String([expected].flat()[0]));
    });

    test('leaving the untouched date keeps its seconds', () => {
        open('general');
        const before = font.date.getTime();
        editDuring(field('date'), () => {});
        expect(font.date.getTime()).toBe(before);
    });

    test('editing one version part keeps a remote edit of the other', () => {
        open('general');
        editDuring(field('version'), () => (font.version = [1, 9]), '2');
        expect(font.version).toEqual([2, 9]);
    });

    test('a refused edit shows the last committed value', () => {
        open('general');
        const upm = field('upm');
        upm.focus();
        upm.value = '2048';
        upm.blur();
        upm.focus();
        upm.value = '';
        upm.blur();
        expect(upm.value).toBe('2048');
        expect(font.upm).toBe(2048);
    });

    test('custom OpenType values: untouched field and single bits', () => {
        open('custom_ot_values');
        editDuring(
            field('custom_ot_values.os2_vendor_id'),
            () => (font.custom_ot_values.os2_vendor_id = 'NEW')
        );
        expect(font.custom_ot_values.os2_vendor_id).toBe('NEW');

        const input = document.querySelector(
            '.fontinfo-bit-list input[type="checkbox"]'
        );
        const row = input.closest('[data-font-field]');
        const key = row
            .getAttribute('data-font-field')
            .replace('custom_ot_values.', '');
        font.custom_ot_values[key] = 1 << 12;
        input.checked = true;
        input.dispatchEvent(new Event('change'));
        expect(font.custom_ot_values[key] & (1 << 12)).toBe(1 << 12);
        expect(font.custom_ot_values[key]).not.toBe(1 << 12);
    });

    test.each([
        ['masters.1.metrics.ascender', undefined, 750],
        ['masters.1.metrics.ascender', '760', 760]
    ])('%s typed %s stays on its station', (name, typed, expected) => {
        open('masters', 1);
        editDuring(field(name), () => font.stations.shift(), typed);
        expect(font.stations.map((s) => s.metrics.ascender)).toEqual([
            expected,
            800
        ]);
    });

    test('the rebuilt panel shows the value it committed on the way', () => {
        open('masters', 0);
        editDuring(
            field('masters.0.metrics.ascender'),
            () => font.stations.pop(),
            '710'
        );
        expect(font.stations[0].metrics.ascender).toBe(710);
        expect(field('masters.0.metrics.ascender').value).toBe('710');
    });

    test('station and instance names and locations follow the record', () => {
        open('masters', 1);
        editDuring(field('masters.1.name'), () => font.stations.shift(), 'X');
        expect(font.stations.map((s) => s.name.dflt)).toEqual(['X', 'M2']);

        open('masters', 0);
        editDuring(
            field('masters.0.location.wght'),
            () => font.stations.unshift(station('M9', 1)),
            '55'
        );
        expect(font.stations.map((s) => s.location.wght)).toEqual([1, 55, 800]);

        open('instances', 1);
        editDuring(
            field('instances.1.linked_style'),
            () => font.instances.shift(),
            'Bold'
        );
        expect(font.instances.map((i) => i.linked_style)).toEqual([
            'Bold',
            'I2'
        ]);
    });

    test('an edit of a deleted record is dropped', () => {
        open('masters', 1);
        editDuring(
            field('masters.1.metrics.ascender'),
            () => font.stations.splice(1, 1),
            '1'
        );
        expect(font.stations.map((s) => s.metrics.ascender)).toEqual([
            700, 800
        ]);
    });

    test('a location edit for a removed axis is dropped', () => {
        open('masters', 0);
        editDuring(
            field('masters.0.location.wght'),
            () => font.axes.shift(),
            '1'
        );
        expect(font.stations[0].location.wght).toBe(700);
    });

    test('axis fields follow the tag, also after renaming it', () => {
        open('axes', 1);
        editDuring(field('axes.1.min'), () => font.axes.reverse(), '50');
        expect(font.axes.map((a) => [a.tag, a.min])).toEqual([
            ['wdth', 50],
            ['wght', 100]
        ]);

        open('axes', 0);
        editDuring(field('axes.0.tag'), () => {}, 'WDTH');
        editDuring(field('axes.0.max'), () => {}, '901');
        expect(font.axes[0]).toMatchObject({ tag: 'WDTH', max: 901 });
    });

    test('a localized name keeps a language a collaborator added', () => {
        open('names');
        editDuring(
            field('family_name', 'data-name-field'),
            () => (font.names.family_name = { dflt: 'A', DEU: 'D' }),
            'B'
        );
        expect(font.names.family_name).toEqual({ dflt: 'B', DEU: 'D' });
    });

    test('a field of the previous font never writes to the next one', () => {
        open('general');
        const note = field('note');
        note.focus();
        note.value = 'Typed';
        window.fontManager.currentFont = { markDirty: jest.fn() };
        window.currentFontModel = { ...font, note: 'Next font' };
        note.blur();
        expect(window.currentFontModel.note).toBe('Next font');
    });

    test('saving waits for an axis tag that waits for glyphs, closing asks', async () => {
        open('axes', 0);
        let load;
        window.fontManager.usesLocalSparseHydration = () => true;
        window.fontManager.hydrateAllLocalGlyphs = () =>
            new Promise((resolve) => (load = resolve));
        font.glyphs = [];
        editDuring(field('axes.0.tag'), () => {}, 'WGHT');
        expect(font.axes[0].tag).toBe('wght');
        expect(commitPendingEditsNow()).toBe(true);
        const saved = flushPendingEdits().then(() => font.axes[0].tag);
        load();
        expect(await saved).toBe('WGHT');
        expect(commitPendingEditsNow()).toBe(false);
    });

    test('closing asks about an axis tag that is still being typed', () => {
        open('axes', 0);
        const tag = field('axes.0.tag');
        tag.focus();
        tag.value = 'WGHT';
        tag.dispatchEvent(new Event('input', { bubbles: true }));
        expect(commitPendingEditsNow()).toBe(true);
    });

    test('a removal that waits for glyphs deletes the axis chosen', async () => {
        open('axes', 1);
        window.fontManager.usesLocalSparseHydration = () => true;
        window.fontManager.hydrateAllLocalGlyphs = async () => {
            font.axes.unshift(axis('opsz'));
        };
        manager.setDeleteConfirmationHandler(true);
        font.glyphs = [];
        await manager.removeSelectedAxisRecord();
        manager.setDeleteConfirmationHandler(null);
        expect(font.axes.map((a) => a.tag)).toEqual(['opsz', 'wght']);
    });

    test('a reorder that waits for glyphs stops when the order changed', async () => {
        open('axes', 0);
        window.fontManager.usesLocalSparseHydration = () => true;
        window.fontManager.hydrateAllLocalGlyphs = async () => {
            font.axes.unshift(axis('opsz'));
        };
        await manager.reorderAxesList(0, 2);
        expect(font.axes.map((a) => a.tag)).toEqual(['opsz', 'wght', 'wdth']);
    });

    test('axis map: leaving an untouched field writes nothing', () => {
        const onCommit = jest.fn();
        const editor = new AxisMapEditor({
            axis: {
                ...axis('wght'),
                map: [
                    [100, 20.4],
                    [900, 180]
                ]
            },
            onCommit
        });
        document.body.appendChild(editor.element);
        const input = () =>
            editor.element.querySelector('.fontinfo-axis-map-row-designspace');
        input().focus();
        input().blur();
        expect(onCommit).not.toHaveBeenCalled();
        input().focus();
        input().value = '30';
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
        expect(onCommit).toHaveBeenCalledTimes(1);
        editor.element.remove();
    });
});
