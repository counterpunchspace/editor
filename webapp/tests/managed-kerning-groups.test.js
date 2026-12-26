/**
 * End-to-end Jest unit tests for automatic & managed kerning groups:
 * - Phase 1: safe composite assignment (no silent overwrite, no orphan single-member groups)
 * - Phase 2: managed mode, manual overrides, Fill Missing vs Replace All with pair migration,
 *   base-to-composite propagation, and Convert to Counterpunch summary & dialog
 * - Phase 3: property panel auto chips + inline popover, group rename/merge, pair cleanup,
 *   and Kerning Editor Groups tab
 */

import {
    Font,
    withDeferredAutomaticKerningGroups
} from '../js/babelfont-model';
import {
    buildEditViewKerningGroupSide,
    commitKerningGroupMembershipEdit,
    renderKerningGroupWidget
} from '../js/glyph-canvas/kerning-group-widget';
import {
    buildDerivedKerningGroupOperations,
    collectSkillKerningGlyphInputs,
    inspectGlyphKerningGroupStatus,
    resetGlyphKerningGroupsToAuto
} from '../js/skills/managed-kerning-groups';
import { extractKerningFeatureRoles } from '../js/skills/feature-code-reader';
import { collectNonGlyphChangeHints } from '../js/committed-change-policy';
import { formatConvertToCounterpunchSummary } from '../js/convert-to-counterpunch-dialog';

function makeRectPath(x1, y1, x2, y2) {
    return {
        closed: true,
        nodes: [
            { x: x1, y: y1, nodetype: 'Line' },
            { x: x2, y: y1, nodetype: 'Line' },
            { x: x2, y: y2, nodetype: 'Line' },
            { x: x1, y: y2, nodetype: 'Line' }
        ]
    };
}

function makeTestFont(overrides = {}) {
    return Font.fromData({
        upm: 1000,
        version: [1, 0],
        date: '2026-01-01T00:00:00Z',
        axes: [],
        instances: [],
        masters: [
            {
                id: 'M0',
                name: { dflt: 'Regular' },
                location: {},
                guides: [],
                metrics: {
                    Ascender: 800,
                    CapHeight: 700,
                    XHeight: 500,
                    Descender: -200
                },
                kerning: {
                    'A:V': -60,
                    '@OldA:@OldV': -50
                },
                kerning_rtl: {}
            }
        ],
        glyphs: [
            {
                name: 'A',
                category: 'Base',
                codepoints: [65],
                exported: true,
                layers: [
                    {
                        id: 'A-M0',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [makeRectPath(50, 0, 550, 700)],
                        anchors: [
                            { name: 'top', x: 300, y: 700 },
                            { name: '#exit', x: 550, y: 150 }
                        ],
                        guides: [],
                        format_specific: {}
                    }
                ],
                format_specific: {}
            },
            {
                name: 'E',
                category: 'Base',
                codepoints: [69],
                exported: true,
                layers: [
                    {
                        id: 'E-M0',
                        width: 500,
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [makeRectPath(50, 0, 450, 700)],
                        anchors: [{ name: '#entry', x: 50, y: 150 }],
                        guides: [],
                        format_specific: {}
                    }
                ],
                format_specific: {}
            },
            {
                name: 'V',
                category: 'Base',
                codepoints: [86],
                exported: true,
                layers: [
                    {
                        id: 'V-M0',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [makeRectPath(50, 0, 550, 700)],
                        anchors: [],
                        guides: [],
                        format_specific: {}
                    }
                ],
                format_specific: {}
            },
            {
                name: 'acutecomb',
                category: 'Mark',
                codepoints: [769],
                exported: true,
                layers: [
                    {
                        id: 'acute-M0',
                        width: 0,
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [],
                        anchors: [{ name: '_top', x: 0, y: 500 }],
                        guides: [],
                        format_specific: {}
                    }
                ],
                format_specific: {}
            },
            {
                name: 'Aacute',
                category: 'Base',
                codepoints: [193],
                exported: true,
                layers: [
                    {
                        id: 'Aacute-M0',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [
                            {
                                reference: 'A',
                                transform: { translation: [0, 0] },
                                format_specific: {
                                    'com.schriftgestalt.Glyphs.alignment': 1
                                }
                            },
                            {
                                reference: 'acutecomb',
                                transform: { translation: [300, 200] },
                                format_specific: {
                                    'com.schriftgestalt.Glyphs.alignment': 1
                                }
                            }
                        ],
                        anchors: [],
                        guides: [],
                        format_specific: {}
                    }
                ],
                format_specific: {}
            },
            {
                name: 'ManualAacute',
                category: 'Base',
                codepoints: [],
                exported: true,
                layers: [
                    {
                        id: 'ManualAacute-M0',
                        width: 600,
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [
                            {
                                reference: 'A',
                                transform: { translation: [0, 0] },
                                format_specific: {}
                            },
                            {
                                reference: 'acutecomb',
                                transform: { translation: [300, 200] },
                                format_specific: {}
                            }
                        ],
                        anchors: [],
                        guides: [],
                        format_specific: {}
                    }
                ],
                format_specific: {}
            }
        ],
        names: { family_name: { dflt: 'TestSans' } },
        features: { classes: {}, prefixes: {}, features: [] },
        first_kern_groups: { OldA: ['A'] },
        second_kern_groups: { OldV: ['V'] },
        format_specific: {},
        ...overrides
    });
}

describe('Managed kerning groups end-to-end', () => {
    test('enabling automatic alignment preserves existing composite kerning groups', () => {
        const font = makeTestFont({
            first_kern_groups: { OldA: ['A'], CustomRight: ['ManualAacute'] },
            second_kern_groups: {}
        });
        const drawing = font.findGlyph('ManualAacute').drawings[0];
        for (const comp of drawing.components) {
            comp.automaticAlignment = true;
        }
        // Existing right group is preserved; empty left group is inherited from A.
        expect(font.first_kern_groups.CustomRight).toEqual(['ManualAacute']);
        expect(font.first_kern_groups.OldA).toEqual(['A']);
        expect(font.second_kern_groups.A).toEqual(['A', 'ManualAacute']);
    });

    test('convertMatchingManualComponentsToAutomatic respects assignKerningGroups=false', () => {
        const font = makeTestFont({
            first_kern_groups: {},
            second_kern_groups: {}
        });
        const res = font.convertMatchingManualComponentsToAutomatic({
            assignKerningGroups: false
        });
        expect(res.convertedGlyphNames.has('ManualAacute')).toBe(true);
        expect(font.first_kern_groups).toEqual({});
        expect(font.second_kern_groups).toEqual({});
    });

    test('deferred component addition avoids orphan single-member base groups on ligatures', () => {
        const font = makeTestFont({
            first_kern_groups: {},
            second_kern_groups: {}
        });
        const ae = font.addGlyph('AE', 'Base');
        const drawing = ae.drawings[0];
        withDeferredAutomaticKerningGroups(() => {
            drawing.addComponent('A');
            drawing.addComponent('E');
        });
        drawing.assignAutomaticCompositeKerningGroups();

        // AE gets left group A and right group E — no orphan first_kern_groups['A']!
        expect(font.second_kern_groups).toEqual({ A: ['A', 'AE'] });
        expect(font.first_kern_groups).toEqual({ E: ['AE', 'E'] });
    });

    test('fill-missing keeps existing groups while replace-all replaces and migrates pairs', () => {
        const hints = {
            A: { left: 'A', right: 'A' },
            E: { left: 'H', right: 'E' },
            V: { left: 'V', right: 'V' }
        };

        const fillFont = makeTestFont();
        expect(fillFont.counterpunchManagesKerningGroups).toBe(false);
        const fillPlan = fillFont.applyAutomaticKerningGroups(hints, {
            mode: 'fill-missing',
            enableManaged: true
        });
        expect(fillFont.counterpunchManagesKerningGroups).toBe(true);
        // Existing OldA on A's right is kept, and Aacute inherits OldA!
        expect(fillFont.first_kern_groups.OldA).toEqual(['A', 'Aacute']);
        expect(fillFont.second_kern_groups.A).toEqual(['A', 'Aacute']);
        expect(fillFont.second_kern_groups.H).toEqual(['E']);
        expect(fillPlan.migratedPairCount).toBe(0);

        const replaceFont = makeTestFont();
        const replacePlan = replaceFont.applyAutomaticKerningGroups(hints, {
            mode: 'replace-all',
            enableManaged: true
        });
        expect(replaceFont.counterpunchManagesKerningGroups).toBe(true);
        expect(replaceFont.first_kern_groups.A).toEqual(['A', 'Aacute']);
        expect(replaceFont.first_kern_groups.OldA).toBeUndefined();
        expect(replaceFont.second_kern_groups.V).toEqual(['V']);
        expect(replacePlan.migratedPairCount).toBe(1);
        expect(replaceFont.stations[0].kerning['@A:@V']).toBe(-50);
        expect(replaceFont.stations[0].kerning['@OldA:@OldV']).toBeUndefined();
    });

    test('base group change propagates to matching composites and skips diverged overrides without per-glyph metadata', () => {
        const font = makeTestFont({
            first_kern_groups: { A: ['A', 'Aacute'] },
            second_kern_groups: { A: ['A', 'Aacute'] },
            format_specific: {
                'com.counterpunch.automatic-kerning-groups': true
            }
        });

        // Change A's right group -> Aacute follows automatically, zero per-glyph metadata written
        commitKerningGroupMembershipEdit(
            font,
            'first',
            ['A'],
            'A_wide',
            true,
            undefined,
            { replaceExisting: true }
        );
        expect(font.findGlyph('A').format_specific || {}).toEqual({});
        expect(font.first_kern_groups.A_wide).toEqual(['A', 'Aacute']);

        // Manually override Aacute's right group (just editing the group, no metadata),
        // then move A again -> Aacute stays put because it no longer matched A's prior group
        commitKerningGroupMembershipEdit(
            font,
            'first',
            ['Aacute'],
            'Aacute_custom',
            true,
            undefined,
            { replaceExisting: true }
        );
        expect(font.findGlyph('Aacute').format_specific || {}).toEqual({});
        commitKerningGroupMembershipEdit(
            font,
            'first',
            ['A'],
            'A_narrow',
            true,
            undefined,
            { replaceExisting: true }
        );
        expect(font.first_kern_groups.Aacute_custom).toEqual(['Aacute']);
        expect(font.first_kern_groups.A_narrow).toEqual(['A']);

        // Reset Aacute right side to automatic -> rejoins A_narrow
        resetGlyphKerningGroupsToAuto(font, 'first', ['Aacute'], {});
        expect(font.first_kern_groups.A_narrow).toEqual(['A', 'Aacute']);
    });

    test('renameKerningGroup, mergeKerningGroups, and cleanUpKerningPairs update groups and pairs', () => {
        const font = makeTestFont();
        const renamed = font.renameKerningGroup('first', 'OldA', 'A_right');
        expect(renamed.changed).toBe(true);
        expect(renamed.updatedPairCount).toBe(1);
        expect(font.first_kern_groups.A_right).toEqual(['A']);
        expect(font.stations[0].kerning['@A_right:@OldV']).toBe(-50);

        font.first_kern_groups = {
            ...font.first_kern_groups,
            Extra: ['Aacute']
        };
        font.stations[0].kerning = {
            ...font.stations[0].kerning,
            '@Extra:V': -30
        };
        const merged = font.mergeKerningGroups('first', 'Extra', 'A_right');
        expect(merged.changed).toBe(true);
        expect(merged.movedMemberCount).toBe(1);
        expect(merged.migratedPairCount).toBe(1);
        expect(font.first_kern_groups.A_right).toEqual(['A', 'Aacute']);
        expect(font.stations[0].kerning['@A_right:V']).toBe(-30);

        // Redundant direct exception matches @A_right:V = -30 -> cleaned up
        font.stations[0].kerning = {
            ...font.stations[0].kerning,
            'A:V': -30
        };
        const plan = font.planKerningPairCleanup();
        expect(plan.removedRedundantCount).toBe(1);
        const cleaned = font.cleanUpKerningPairs();
        expect(cleaned.removedRedundantCount).toBe(1);
        expect(font.stations[0].kerning['A:V']).toBeUndefined();
    });

    test('property panel widget reflects automatic sync indicator and manual override status dynamically', () => {
        const font = makeTestFont({
            first_kern_groups: { A: ['A', 'Aacute'] },
            second_kern_groups: { A: ['A'], Aacute_left: ['Aacute'] },
            format_specific: {
                'com.counterpunch.automatic-kerning-groups': true
            }
        });

        const autoStatus = inspectGlyphKerningGroupStatus(
            font,
            'Aacute',
            'first'
        );
        expect(autoStatus.status).toBe('auto');
        expect(autoStatus.isManualOverride).toBe(false);
        expect(autoStatus.sourceLabel).toContain('A');

        const manualStatus = inspectGlyphKerningGroupStatus(
            font,
            'Aacute',
            'second'
        );
        expect(manualStatus.status).toBe('manual');
        expect(manualStatus.isManualOverride).toBe(true);
        expect(manualStatus.expectedGroup).toBe('A');

        const parent = document.createElement('div');
        const center = document.createElement('div');
        renderKerningGroupWidget(parent, {
            startSide: buildEditViewKerningGroupSide(
                'second',
                ['Aacute'],
                font.second_kern_groups,
                false,
                font
            ),
            endSide: buildEditViewKerningGroupSide(
                'first',
                ['Aacute'],
                font.first_kern_groups,
                false,
                font
            ),
            center
        });

        const autoPill = parent.querySelector(
            '.glyph-kerning-pill[data-kerning-side="first"]'
        );
        const manualPill = parent.querySelector(
            '.glyph-kerning-pill[data-kerning-side="second"]'
        );
        expect(autoPill?.classList.contains('glyph-kerning-pill-auto')).toBe(
            true
        );
        expect(
            autoPill?.querySelector('.glyph-kerning-pill-auto-icon')
                ?.textContent
        ).toBe('sync');
        expect(
            manualPill?.classList.contains('glyph-kerning-pill-manual-override')
        ).toBe(true);
        expect(
            manualPill?.querySelector('.glyph-kerning-pill-auto-icon')
        ).toBeNull();
    });

    test('formatConvertToCounterpunchSummary includes kerning group assignments and migrated pairs', () => {
        expect(
            formatConvertToCounterpunchSummary({
                kerningGroupChangeCount: 12,
                migratedKerningPairCount: 4,
                enabledManagedKerningGroups: true
            })
        ).toBe(
            'Updated 12 kerning group assignments and migrated 4 kerning pairs.'
        );

        expect(
            formatConvertToCounterpunchSummary({
                kerningGroupChangeCount: 0,
                migratedKerningPairCount: 0,
                enabledManagedKerningGroups: true
            })
        ).toBe('Enabled automatic kerning groups.');
    });

    test('rename @A -> @AA then Reset to automatic preserves kerning for single-member, composite, and multi-member groups', () => {
        // Case 1: Single base + automatic composite in @A, rename -> @AA, then reset A to automatic
        const font = makeTestFont({
            first_kern_groups: { A: ['A', 'Aacute'] },
            second_kern_groups: { V: ['V'] },
            format_specific: {
                'com.counterpunch.automatic-kerning-groups': true
            },
            masters: [
                {
                    id: 'M0',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: { '@A:@V': -50 }
                }
            ]
        });
        const renamed = font.renameKerningGroup('first', 'A', 'AA');
        expect(renamed.changed).toBe(true);
        expect(font.stations[0].kerning['@AA:@V']).toBe(-50);

        // Reset A's right side (first) to automatic -> A & Aacute return to @A, @A:@V = -50 survives, dead @AA:@V pruned
        resetGlyphKerningGroupsToAuto(font, 'first', ['A'], {
            A: { left: 'A', right: 'A' }
        });
        expect(font.first_kern_groups).toEqual({ A: ['A', 'Aacute'] });
        expect(font.stations[0].kerning['@A:@V']).toBe(-50);
        expect(font.stations[0].kerning['@AA:@V']).toBeUndefined();
        // Opposite side (left / second_kern_groups) untouched (A stayed ungrouped on left)
        expect(font.second_kern_groups.A).toBeUndefined();

        // Case 2: Multi-member group @AA = [A, V] with @AA:@V = -50;
        // reset ONLY A to @A -> @A:@V = -50 copied for A while @AA:@V = -50 stays for V!
        const font2 = makeTestFont({
            first_kern_groups: { AA: ['A', 'V'] },
            second_kern_groups: { V: ['V'] },
            format_specific: {
                'com.counterpunch.automatic-kerning-groups': true
            },
            masters: [
                {
                    id: 'M0',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: { '@AA:@V': -50 }
                }
            ]
        });
        resetGlyphKerningGroupsToAuto(font2, 'first', ['A'], {
            A: { left: 'A', right: 'A' }
        });
        expect(font2.first_kern_groups).toEqual({ AA: ['V'], A: ['A'] });
        expect(font2.stations[0].kerning['@AA:@V']).toBe(-50);
        expect(font2.stations[0].kerning['@A:@V']).toBe(-50);

        // Now reset V to @A too -> @AA empties and dead @AA:@V orphan is pruned!
        resetGlyphKerningGroupsToAuto(font2, 'first', ['V'], {
            V: { left: 'V', right: 'A' }
        });
        expect(font2.first_kern_groups).toEqual({ A: ['A', 'V'] });
        expect(font2.stations[0].kerning['@A:@V']).toBe(-50);
        expect(font2.stations[0].kerning['@AA:@V']).toBeUndefined();
    });

    test('creating a new group, removing last member, and bridged finalizer reconcile pairs without leaving orphans', () => {
        // Splitting A + Aacute out of @OldA into new @A_wide preserves kerning and prunes @OldA
        const font = makeTestFont({
            first_kern_groups: { OldA: ['A', 'Aacute'] },
            second_kern_groups: { OldV: ['V'] },
            format_specific: {
                'com.counterpunch.automatic-kerning-groups': true
            },
            masters: [
                {
                    id: 'M0',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: { '@OldA:@OldV': -50 }
                }
            ]
        });
        commitKerningGroupMembershipEdit(
            font,
            'first',
            ['A'],
            'A_wide',
            true,
            undefined,
            { replaceExisting: true }
        );
        expect(font.first_kern_groups).toEqual({ A_wide: ['A', 'Aacute'] });
        expect(font.stations[0].kerning['@A_wide:@OldV']).toBe(-50);
        expect(font.stations[0].kerning['@OldA:@OldV']).toBeUndefined();

        // Removing the last members of @A_wide prunes dead @A_wide:@OldV orphan
        commitKerningGroupMembershipEdit(
            font,
            'first',
            ['A', 'Aacute'],
            'A_wide',
            false
        );
        expect(font.first_kern_groups).toEqual({});
        expect(font.stations[0].kerning['@A_wide:@OldV']).toBeUndefined();

        // Bridged transaction finalizer works even when managed mode is OFF (imported font)
        const manualFont = makeTestFont({
            first_kern_groups: { OO: ['A'] },
            second_kern_groups: { V: ['V'] },
            masters: [
                {
                    id: 'M0',
                    name: { dflt: 'Regular' },
                    location: {},
                    guides: [],
                    metrics: {},
                    kerning: { '@OO:@V': -45 }
                }
            ]
        });
        const prevFont = window.currentFontModel;
        window.currentFontModel = manualFont;
        try {
            manualFont.first_kern_groups = { O: ['A'] };
            const derived = buildDerivedKerningGroupOperations(
                [
                    {
                        path: ['first_kern_groups'],
                        op: 'set',
                        oldValue: { OO: ['A'] },
                        newValue: { O: ['A'] }
                    }
                ],
                { label: 'Reset kerning group to automatic' }
            );
            expect(
                derived.some(
                    (op) =>
                        op.path[0] === 'masters' &&
                        op.path[1] === 0 &&
                        op.path[2] === 'kerning'
                )
            ).toBe(true);
            expect(manualFont.stations[0].kerning['@O:@V']).toBe(-45);
            expect(manualFont.stations[0].kerning['@OO:@V']).toBeUndefined();
        } finally {
            window.currentFontModel = prevFont;
        }
    });

    test('collectNonGlyphChangeHints emits both kerning-groups and kerning-value when a kerning-groups transaction rewrites station kerning', () => {
        const hints = collectNonGlyphChangeHints([
            {
                path: 'first_kern_groups',
                compileEditType: 'kerning-groups'
            },
            {
                path: 'masters.0.kerning',
                compileEditType: 'kerning-groups'
            }
        ]);
        expect(hints).toContain('kerning-groups');
        expect(hints).toContain('kerning-value');
    });

    test('extractKerningFeatureRoles detects tabular, case, smallcap, and mini-scale roles from OpenType features before conversion', () => {
        const features = {
            classes: {},
            prefixes: {},
            features: [
                [
                    'pnum',
                    {
                        code: 'sub zero by zero.prop;\nsub one by one.prop;'
                    }
                ],
                [
                    'tnum',
                    {
                        code: 'sub zero.prop by zero;\nsub dollar by dollar.tab;'
                    }
                ],
                [
                    'zero',
                    {
                        code: 'sub zero by zero.slash;'
                    }
                ],
                [
                    'case',
                    {
                        code: 'sub hyphen by capHyphen;'
                    }
                ],
                [
                    'smcp',
                    {
                        code: 'sub c by cSmall;'
                    }
                ],
                [
                    'sups',
                    {
                        code: 'sub one by oneSuper;'
                    }
                ]
            ]
        };
        const roles = extractKerningFeatureRoles(features);
        // Un-suffixed default `zero`..`nine` proven tabular because `pnum` swaps them out & `tnum` targets `zero`
        expect(roles.get('zero')?.tabular).toBe(true);
        expect(roles.get('one')?.tabular).toBe(true);
        expect(roles.get('zero.prop')?.tabular).toBeUndefined();
        // Slashed zero of tabular `zero` inherits tabular=true
        expect(roles.get('zero.slash')?.tabular).toBe(true);
        // Arbitrary target of `tnum` marked tabular
        expect(roles.get('dollar.tab')?.tabular).toBe(true);
        // Unconventional `.case` / `.smcp` / `.sups` names carry feature tag + source glyph
        expect(roles.get('capHyphen')).toEqual({
            features: ['case'],
            featureSource: 'hyphen'
        });
        expect(roles.get('cSmall')).toEqual({
            features: ['smcp'],
            featureSource: 'c'
        });
        expect(roles.get('oneSuper')).toEqual({
            features: ['sups'],
            featureSource: 'one'
        });

        // collectSkillKerningGlyphInputs forwards feature roles on font glyphs
        const font = makeTestFont({
            features,
            glyphs: [
                {
                    name: 'zero',
                    category: 'Base',
                    codepoints: [48],
                    exported: true,
                    layers: []
                },
                {
                    name: 'capHyphen',
                    category: 'Base',
                    codepoints: [],
                    exported: true,
                    layers: []
                }
            ]
        });
        const inputs = collectSkillKerningGlyphInputs(font);
        const byName = Object.fromEntries(inputs.map((i) => [i.name, i]));
        expect(byName.zero.tabular).toBe(true);
        expect(byName.capHyphen.features).toEqual(['case']);
        expect(byName.capHyphen.featureSource).toBe('hyphen');
    });

    test('replace-all copies split groups, preserves lossless merge conflict exceptions, keeps custom glyphs, and ungroups tabular glyphs', () => {
        const font = makeTestFont({
            glyphs: [
                {
                    name: 'O',
                    category: 'Base',
                    codepoints: [0x4f],
                    exported: true,
                    layers: []
                },
                {
                    name: 'Oacute',
                    category: 'Base',
                    codepoints: [0xd3],
                    exported: true,
                    layers: []
                },
                {
                    name: 'Q',
                    category: 'Base',
                    codepoints: [0x51],
                    exported: true,
                    layers: []
                },
                {
                    name: 'J',
                    category: 'Base',
                    codepoints: [0x4a],
                    exported: true,
                    layers: []
                },
                {
                    name: 'hyphen',
                    category: 'Base',
                    codepoints: [0x2d],
                    exported: true,
                    layers: []
                },
                {
                    name: 'hyphen.case',
                    category: 'Base',
                    codepoints: [],
                    exported: true,
                    layers: []
                },
                {
                    name: 'zero.tf',
                    category: 'Base',
                    codepoints: [],
                    exported: true,
                    layers: []
                },
                {
                    name: 'ornament',
                    category: 'Base',
                    codepoints: [],
                    exported: true,
                    layers: []
                }
            ],
            first_kern_groups: {
                OldO: ['O', 'Oacute'],
                OldQ: ['Q'],
                hyphen: ['hyphen', 'hyphen.case'],
                OldZero: ['zero.tf'],
                CustomOrn: ['ornament']
            },
            second_kern_groups: {
                J: ['J']
            },
            masters: [
                {
                    id: 'm1',
                    name: 'Regular',
                    location: { wght: 400 },
                    kerning: {
                        '@OldO:@J': -50,
                        '@OldQ:@J': -10,
                        '@hyphen:@J': -40
                    },
                    kerning_rtl: {}
                }
            ]
        });

        const hints = {
            'O': { left: 'O', right: 'O' },
            'Oacute': { left: 'O', right: 'O' },
            'Q': { left: 'O', right: 'O' },
            'J': { left: 'J', right: 'J' },
            'hyphen': { left: 'hyphen', right: 'hyphen' },
            'hyphen.case': { left: 'hyphen.case', right: 'hyphen.case' },
            'zero.tf': { exclude: true }
        };

        // Fill-missing leaves zero.tf's existing OldZero group untouched
        const fillPlan = font.planAutomaticKerningGroups(hints, {
            mode: 'fill-missing'
        });
        expect(fillPlan.nextFirstGroups.OldZero).toEqual(['zero.tf']);

        // Replace-all applies all 6 conduct rules
        const plan = font.applyAutomaticKerningGroups(hints, {
            mode: 'replace-all',
            enableManaged: true
        });
        // Rule 1: split copies @hyphen:@J = -40 onto @hyphen.case:@J = -40
        expect(font.first_kern_groups.hyphen).toEqual(['hyphen']);
        expect(font.first_kern_groups['hyphen.case']).toEqual(['hyphen.case']);
        expect(font.stations[0].kerning['@hyphen:@J']).toBe(-40);
        expect(font.stations[0].kerning['@hyphen.case:@J']).toBe(-40);

        // Rule 3: dominant @OldO (-50) wins @O:@J; minority Q (-10) preserved as exception
        expect(font.first_kern_groups.O).toEqual(['O', 'Oacute', 'Q']);
        expect(font.stations[0].kerning['@O:@J']).toBe(-50);
        expect(font.stations[0].kerning['Q:@J']).toBe(-10);
        expect(plan.preservedExceptionCount).toBe(1);

        // Rule 4: custom glyph without hint keeps its existing group
        expect(font.first_kern_groups.CustomOrn).toEqual(['ornament']);

        // Rule 5: tabular glyph explicitly removed from kerning groups
        expect(font.first_kern_groups.OldZero).toBeUndefined();
        expect(
            plan.changes.some(
                (c) => c.glyph === 'zero.tf' && c.source === 'exclude:tabular'
            )
        ).toBe(true);

        // Rule 6: emptied @OldO and @OldQ orphans pruned
        expect(font.stations[0].kerning['@OldO:@J']).toBeUndefined();
        expect(font.stations[0].kerning['@OldQ:@J']).toBeUndefined();
    });

    test('formatConvertToCounterpunchSummary reports preserved conflict exceptions and ungrouped tabular glyphs', () => {
        expect(
            formatConvertToCounterpunchSummary({
                kerningGroupChangeCount: 6,
                migratedKerningPairCount: 4,
                preservedKerningExceptionCount: 2,
                excludedTabularKerningCount: 10
            })
        ).toBe(
            'Updated 6 kerning group assignments, migrated 4 kerning pairs, preserved 2 conflict exceptions, and ungrouped 10 tabular glyphs.'
        );
    });

    test('PM-C1: collectSkillKerningGlyphInputs with onlyGlyphNames uses findGlyph without scanning font.glyphs', () => {
        const targetGlyph = {
            name: 'A',
            codepoints: [65],
            category: 'Base'
        };
        const glyphsGetter = jest.fn(() => {
            throw new Error('should not iterate font.glyphs');
        });
        const findGlyph = jest.fn((name) =>
            name === 'A' ? targetGlyph : undefined
        );
        const mockFont = {
            docHandle: 0,
            features: null,
            findGlyph,
            get glyphs() {
                return glyphsGetter();
            }
        };

        const inputs = collectSkillKerningGlyphInputs(
            mockFont,
            new Set(['A', 'missing'])
        );

        expect(findGlyph).toHaveBeenCalledWith('A');
        expect(findGlyph).toHaveBeenCalledWith('missing');
        expect(glyphsGetter).not.toHaveBeenCalled();
        expect(inputs).toEqual([
            { name: 'A', codepoints: [65], category: 'Base' }
        ]);
    });
});
