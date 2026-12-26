import fs from 'fs';
import path from 'path';
import {
    closeRustDoc,
    copyRustDoc,
    getRustDocBackend,
    retainRustDocHandle,
    runRustAddAxis,
    runRustAddStation
} from '../js/rust-doc-store';
import {
    computeFontDiff,
    resolveDrawingShapesOnDemand
} from '../js/font-diff/font-diff-model';
import { shapesToSvgPathData } from '../js/ui/font-diff-panel/glyph-outline-svg';

function assertAllNonEmptyGlyphsInterpolated(fontFile, targetLocation) {
    const backend = getRustDocBackend();
    const fontPath = path.resolve(__dirname, '../examples', fontFile);
    const glyphsBytes = new Uint8Array(fs.readFileSync(fontPath));
    const fontJson = backend.open_font_file(fontFile, glyphsBytes);
    const liveHandle = backend.doc_open_json(fontJson);
    const liveToken = retainRustDocHandle(liveHandle);
    const cloneHandle = copyRustDoc(liveHandle);
    const cloneToken = retainRustDocHandle(cloneHandle);

    try {
        expect(liveToken).toBeTruthy();
        expect(cloneToken).toBeTruthy();
        const stationId = 'master-inspect-test';
        const candidateStation = {
            id: stationId,
            name: { dflt: 'Preview Station' },
            location: targetLocation,
            metrics: {},
            kerning: {},
            kerning_rtl: {}
        };

        const res = runRustAddStation(cloneHandle, {
            station: candidateStation
        });
        expect(res).not.toBeNull();
        expect(res.stationId).toBe(stationId);

        const names = JSON.parse(backend.doc_glyph_names_json(liveHandle));
        expect(res.changedGlyphs.length).toBe(names.length);

        const diff = computeFontDiff(liveHandle, cloneHandle, {
            deferShapes: true
        });
        expect(diff.isEmpty).toBe(false);
        expect(diff.stations).toHaveLength(1);
        expect(diff.stations[0].kind).toBe('added');
        expect(diff.glyphs.length).toBe(names.length);

        const nameToIndex = new Map(names.map((n, i) => [n, i]));
        const missingShapes = [];
        let withShapes = 0;
        let intentionallyEmpty = 0;

        for (const g of diff.glyphs) {
            const addedDrawing = g.drawings.find(
                (d) => d.drawingId === stationId
            );
            expect(addedDrawing).toBeDefined();
            expect(addedDrawing.kind).toBe('added');

            resolveDrawingShapesOnDemand(
                liveHandle,
                cloneHandle,
                g,
                addedDrawing
            );

            const svg = shapesToSvgPathData(addedDrawing.afterShapes);
            if (svg.hasPaths) {
                expect(svg.d).not.toMatch(/NaN|Infinity/);
                withShapes += 1;
            } else {
                const idx = nameToIndex.get(g.name);
                const origGlyph = JSON.parse(
                    backend.doc_get_path_json(
                        liveHandle,
                        JSON.stringify(['glyphs', idx])
                    )
                );
                const origLayer = (origGlyph.layers || []).find(
                    (l) => !l.is_background
                );
                const origHasShapes = (origLayer?.shapes || []).length > 0;
                if (origHasShapes) {
                    missingShapes.push({
                        name: g.name,
                        origShapes: origLayer.shapes.length,
                        afterShapes: addedDrawing.afterShapes.length
                    });
                } else {
                    intentionallyEmpty += 1;
                }
            }
        }

        expect(missingShapes).toEqual([]);
        expect(withShapes + intentionallyEmpty).toBe(names.length);
        return { total: names.length, withShapes, intentionallyEmpty };
    } finally {
        closeRustDoc(cloneHandle);
        closeRustDoc(liveHandle);
    }
}

describe('Add station pure-Rust interpolation & Inspect diff', () => {
    test('Fustat.glyphs interpolates all 1,051 non-empty glyphs (interior, exact, and extrapolated locations)', () => {
        const mid = assertAllNonEmptyGlyphsInterpolated('Fustat.glyphs', {
            wght: 100
        });
        expect(mid.total).toBe(1058);
        expect(mid.withShapes).toBe(1051);
        expect(mid.intentionallyEmpty).toBe(7);

        const extrap = assertAllNonEmptyGlyphsInterpolated('Fustat.glyphs', {
            wght: 160
        });
        expect(extrap.withShapes).toBe(1051);
    });

    test('YanoneKaffeesatz.glyphs and ReemKufi.glyphs interpolate every non-empty glyph', () => {
        const yk = assertAllNonEmptyGlyphsInterpolated(
            'YanoneKaffeesatz.glyphs',
            { wght: 68 }
        );
        expect(yk.withShapes).toBeGreaterThan(600);

        const rk = assertAllNonEmptyGlyphsInterpolated('ReemKufi.glyphs', {
            wght: 129
        });
        expect(rk.withShapes).toBeGreaterThan(800);
    });

    test('FeatureVariations.glyphs, NestedComponents.glyphs, and intermediate_layer_on_a.glyphs interpolate every glyph', () => {
        const fv = assertAllNonEmptyGlyphsInterpolated(
            'FeatureVariations.glyphs',
            { wght: 52.5 }
        );
        expect(fv.withShapes).toBe(2);

        const nc = assertAllNonEmptyGlyphsInterpolated(
            'NestedComponents.glyphs',
            { wght: 52.5 }
        );
        expect(nc.withShapes).toBe(5);

        const il = assertAllNonEmptyGlyphsInterpolated(
            'intermediate_layer_on_a.glyphs',
            { wght: 41.5, KSHD: 0, SWSH: 0 }
        );
        expect(il.withShapes).toBe(2);
    });

    test('Fustat.glyphs: pure-Rust addAxis with station copies populates diff stations, axes, and all glyph drawings', () => {
        const backend = getRustDocBackend();
        const fontPath = path.resolve(
            __dirname,
            '../examples',
            'Fustat.glyphs'
        );
        const glyphsBytes = new Uint8Array(fs.readFileSync(fontPath));
        const fontJson = backend.open_font_file('Fustat.glyphs', glyphsBytes);
        const liveHandle = backend.doc_open_json(fontJson);
        const liveToken = retainRustDocHandle(liveHandle);
        const cloneHandle = copyRustDoc(liveHandle);
        const cloneToken = retainRustDocHandle(cloneHandle);
        try {
            expect(liveToken).toBeTruthy();
            expect(cloneToken).toBeTruthy();
            const existingStations = JSON.parse(fontJson).masters;
            const copies = existingStations.map((st) => ({
                sourceStationId: st.id,
                newStationId: `${st.id}-wide`,
                newStationName: `${st.name?.dflt ?? st.id} Expanded`,
                value: 125
            }));
            const res = runRustAddAxis(cloneHandle, {
                tag: 'wdth',
                name: 'Width',
                min: 100,
                default: 100,
                max: 125,
                existingValue: 100,
                copies,
                copyKerning: true,
                copyFreeDrawings: true,
                copyInstances: false
            });
            expect(res).not.toBeNull();
            expect(res.axisTag).toBe('wdth');
            expect(res.addedStationIds.length).toBe(existingStations.length);

            const diff = computeFontDiff(liveHandle, cloneHandle, {
                deferShapes: true
            });
            expect(diff.isEmpty).toBe(false);
            expect(diff.stations.filter((s) => s.kind === 'added').length).toBe(
                existingStations.length
            );
            expect(diff.fontInfo.some((fi) => fi.path?.[0] === 'axes')).toBe(
                true
            );
            expect(diff.glyphs.length).toBeGreaterThan(1000);

            for (const g of [
                diff.glyphs[0],
                diff.glyphs[diff.glyphs.length - 1]
            ]) {
                const addedDrawings = g.drawings.filter(
                    (d) => d.kind === 'added'
                );
                expect(addedDrawings.length).toBeGreaterThanOrEqual(
                    existingStations.length
                );
                for (const d of addedDrawings) {
                    resolveDrawingShapesOnDemand(liveHandle, cloneHandle, g, d);
                }
            }
        } finally {
            closeRustDoc(cloneHandle);
            closeRustDoc(liveHandle);
        }
    });
});
