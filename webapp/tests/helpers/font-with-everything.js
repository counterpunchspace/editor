/**
 * A small font with every field the Babelfont format has, each with a value
 * that isn’t its default. A field added to the format belongs in here too.
 */
const COLOR = { r: 10, g: 20, b: 30, a: 255 };
const name = (text) => ({ dflt: text, DEU: `${text} (de)` });
const guide = (id) => ({
    id,
    pos: { x: 10, y: 20, angle: 30 },
    name: `Guide ${id}`,
    color: { ...COLOR },
    format_specific: { locked: true }
});
const code = (text) => ({
    code: text,
    automatic: true,
    format_specific: { notes: 'n' }
});

function drawing(glyph, station, extra = {}) {
    const id = `${glyph}-${station}`;
    return {
        id,
        width: 500,
        offset: 5,
        vertical_advance: 1000,
        vertical_origin: 880,
        name: `Drawing ${id}`,
        master: { type: 'DefaultForMaster', master: station },
        active: true,
        guides: [guide(`${id}-g1`), guide(`${id}-g2`)],
        shapes: [
            {
                id: `${id}-p`,
                closed: true,
                format_specific: { fill: 'x' },
                nodes: [0, 1, 2, 3].map((place) => ({
                    id: `${id}-n${place}`,
                    x: place * 100,
                    y: (place % 2) * 100,
                    nodetype: 'Line',
                    smooth: false
                }))
            }
        ],
        anchors: ['top', 'bottom'].map((anchor, place) => ({
            id: `${id}-${anchor}`,
            name: anchor,
            x: 250,
            y: place * 700,
            format_specific: { locked: true }
        })),
        color: { ...COLOR },
        format_specific: { 'com.schriftgestalt.Glyphs.metricLeft': '=A' },
        ...extra
    };
}

const station = (id, weight) => ({
    id,
    name: name(id),
    location: { wght: weight, wdth: 100 },
    active: true,
    guides: [guide(`${id}-g1`), guide(`${id}-g2`)],
    metrics: { Ascender: 800, Descender: -200 },
    kerning: { 'A:V': -80, 'V:A': -70, 'a.alt:V': -5, '@Round:V': -10 },
    kerning_rtl: { 'V:A': -15, 'A:V': -12 },
    custom_ot_values: [{ OS2_us_weight_class: weight }],
    format_specific: { weightValue: weight, nested: { list: [1, 2] } }
});

const instance = (id, weight) => ({
    id,
    name: name(id),
    location: { wght: weight, wdth: 100 },
    custom_names: { family_name: name('Custom') },
    variable: true,
    linked_style: 'Regular',
    format_specific: { exports: true }
});

const axis = (tag) => ({
    id: `axis-${tag}`,
    name: name(tag),
    tag,
    min: 100,
    default: 100,
    max: 900,
    map: [
        [100, 100],
        [900, 900]
    ],
    hidden: true,
    values: [100, 900],
    format_specific: { note: 'n' }
});

export function makeFontWithEverything() {
    return {
        upm: 1000,
        version: [1, 2],
        axes: [axis('wght'), axis('wdth')],
        cross_axis_mappings: [
            {
                description: 'First',
                input: { wght: 400 },
                output: { wght: 450 },
                active: false
            },
            {
                description: 'Second',
                input: { wght: 600 },
                output: { wght: 650 },
                active: false
            }
        ],
        instances: [instance('i1', 400), instance('i2', 700)],
        masters: [station('m1', 100), station('m2', 900)],
        glyphs: [
            {
                id: 'glyph-A',
                name: 'A',
                production_name: 'uni0041',
                category: 'Base',
                codepoints: [65, 913],
                exported: false,
                direction: 'LeftToRight',
                component_axes: [axis('_p1'), axis('_p2')],
                layers: [
                    drawing('A', 'm1'),
                    drawing('A', 'm2'),
                    drawing('A', 'free', {
                        master: {
                            type: 'AssociatedWithMaster',
                            master: 'm1'
                        },
                        location: { wght: 500, wdth: 100 },
                        smart_component_location: { _p1: 10 },
                        layer_index: 1
                    }),
                    drawing('A', 'back', {
                        master: {
                            type: 'AssociatedWithMaster',
                            master: 'm1'
                        },
                        is_background: true
                    })
                ],
                format_specific: { leftKerningGroup: 'A' }
            },
            {
                id: 'glyph-V',
                name: 'V',
                category: 'Base',
                codepoints: [86],
                exported: true,
                layers: [drawing('V', 'm1'), drawing('V', 'm2')],
                format_specific: { note: 'v' }
            },
            {
                id: 'glyph-a.alt',
                name: 'a.alt',
                category: 'Base',
                codepoints: [],
                exported: true,
                layers: ['m1', 'm2'].map((id) =>
                    drawing('a.alt', id, {
                        shapes: [
                            {
                                id: `c-${id}`,
                                reference: 'V',
                                transform: {
                                    translation: [10, 20],
                                    scale: [1.5, 1.5],
                                    rotation: 10,
                                    skew: [1, 2]
                                },
                                location: { _p1: 5 },
                                format_specific: { alignment: -1 }
                            }
                        ]
                    })
                )
            }
        ],
        note: 'A note',
        date: '2026-01-01T00:00:00.000Z',
        names: {
            family_name: name('Everything'),
            copyright: name('Copyright'),
            designer: name('Designer')
        },
        custom_ot_values: [{ OS2_fs_type: 4 }, { Head_flags: 3 }],
        variation_sequences: { 65: { 65024: 'a.alt' } },
        features: {
            classes: { Upper: code('A V'), Lower: code('a.alt') },
            prefixes: { Languages: code('languagesystem DFLT dflt;') },
            features: [
                ['liga', code('sub A by V;')],
                ['ss01', code('sub V by A;')],
                ['ss01', code('sub A by a.alt;')]
            ],
            include_paths: ['features/one.fea'],
            format_specific: { note: 'f' }
        },
        first_kern_groups: { Round: ['A', 'V'], Single: ['a.alt'] },
        second_kern_groups: { Round: ['V'], Single: ['A'] },
        format_specific: { 'com.example': { list: [1, 2], text: 'x' } },
        source: 'Everything.glyphs'
    };
}
