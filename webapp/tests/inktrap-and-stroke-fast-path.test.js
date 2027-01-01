import {
    DEFAULT_INKTRAP_CONFIG,
    INKTRAP_FORMAT_SPECIFIC_KEY,
    getInktrapConfig
} from '../js/inktrap-engine';
import { readPathStrokeSettings } from '../js/path-stroke';
import { GLYPHS_ATTR_KEY } from '../js/punch-fill-contours';
import { getRustDocBackend } from '../js/rust-doc-store';

describe('PM-2: getInktrapConfig and readPathStrokeSettings fast-path & minimal serialization', () => {
    test('getInktrapConfig skips JSON/WASM when inktrap keys are absent and serializes only the inktrap key when present', () => {
        const backend = getRustDocBackend();
        const origReader = backend.core_read_inktrap_config;
        const calls = [];
        backend.core_read_inktrap_config = (fsJson) => {
            calls.push(fsJson);
            return JSON.stringify({
                ...DEFAULT_INKTRAP_CONFIG,
                enabled: true,
                depth: 42
            });
        };

        try {
            // 1. Absent inktrap keys: must not touch unrelated keys or call WASM.
            const fsWithoutInktraps = {
                'com.counterpunch.collab.catalog': { huge: 'payload' }
            };
            Object.defineProperty(fsWithoutInktraps, 'shouldNotSerialize', {
                enumerable: true,
                get() {
                    throw new Error(
                        'Unexpected serialization of unrelated key'
                    );
                }
            });
            const cfgDefault = getInktrapConfig({
                format_specific: fsWithoutInktraps
            });
            expect(cfgDefault).toEqual(DEFAULT_INKTRAP_CONFIG);
            expect(calls).toHaveLength(0);

            // 2. Present inktrap key: must call WASM with ONLY the inktrap key.
            const fsWithInktraps = {
                'com.counterpunch.collab.catalog': { huge: 'payload' },
                [INKTRAP_FORMAT_SPECIFIC_KEY]: { enabled: true, depth: 42 }
            };
            Object.defineProperty(fsWithInktraps, 'shouldNotSerialize', {
                enumerable: true,
                get() {
                    throw new Error(
                        'Unexpected serialization of unrelated key'
                    );
                }
            });
            const cfgEnabled = getInktrapConfig({
                format_specific: fsWithInktraps
            });
            expect(cfgEnabled.enabled).toBe(true);
            expect(cfgEnabled.depth).toBe(42);
            expect(calls).toHaveLength(1);
            expect(JSON.parse(calls[0])).toEqual({
                [INKTRAP_FORMAT_SPECIFIC_KEY]: { enabled: true, depth: 42 }
            });
        } finally {
            backend.core_read_inktrap_config = origReader;
        }
    });

    test('readPathStrokeSettings skips JSON/WASM when strokeWidth is absent and serializes only stroke keys when present', () => {
        const backend = getRustDocBackend();
        const origReader = backend.core_read_stroke_settings;
        const calls = [];
        backend.core_read_stroke_settings = (fsJson) => {
            calls.push(fsJson);
            return JSON.stringify({
                strokeWidth: 60,
                strokeHeight: 60,
                strokePos: 0.5,
                lineCapStart: 1,
                lineCapEnd: 0,
                lineJoin: 2
            });
        };

        try {
            // 1. Absent strokeWidth: must not touch penPoints or call WASM.
            const fsNoStroke = {
                'com.schriftgestalt.Glyphs.userData': {
                    penPoints: [{ t: 0.5, width: 40 }]
                },
                [GLYPHS_ATTR_KEY]: { customFlag: true }
            };
            Object.defineProperty(fsNoStroke, 'shouldNotSerialize', {
                enumerable: true,
                get() {
                    throw new Error(
                        'Unexpected serialization of unrelated key'
                    );
                }
            });
            expect(readPathStrokeSettings(fsNoStroke)).toBeNull();
            expect(calls).toHaveLength(0);

            // 2. Present strokeWidth: must serialize ONLY stroke keys under Glyphs.attr.
            const fsWithStroke = {
                'com.schriftgestalt.Glyphs.userData': {
                    penPoints: [{ t: 0.5, width: 40 }]
                },
                [GLYPHS_ATTR_KEY]: {
                    strokeWidth: 60,
                    lineCapStart: 1,
                    lineJoin: 2,
                    unrelatedAttr: 'ignore-me'
                }
            };
            Object.defineProperty(fsWithStroke, 'shouldNotSerialize', {
                enumerable: true,
                get() {
                    throw new Error(
                        'Unexpected serialization of unrelated key'
                    );
                }
            });
            const settings = readPathStrokeSettings(fsWithStroke);
            expect(settings.strokeWidth).toBe(60);
            expect(calls).toHaveLength(1);
            expect(JSON.parse(calls[0])).toEqual({
                [GLYPHS_ATTR_KEY]: {
                    strokeWidth: 60,
                    lineCapStart: 1,
                    lineJoin: 2
                }
            });
        } finally {
            backend.core_read_stroke_settings = origReader;
        }
    });
});
