/**
 * A script changes the font first and the documents after it. Where the
 * documents don’t take a change, the font must not go on showing it: it would
 * be gone at the next open. Here the step that makes changes storable is left
 * out, as it was up to v0.5.0.
 */
import {
    LAYOUTS,
    clone,
    firstDifference,
    modelOf,
    notStored,
    open,
    runScript,
    stored
} from './helpers/applied-changes';
import { makeFontWithEverything } from './helpers/font-with-everything';
import { historyReplayNoticeMessage } from '../js/font-windows/dialogs';
import * as storable from '../js/storable-operations';

test.each([
    [
        'kerning of an existing station',
        (font) => void (font.masters[0].kerning['A:V'] = -33)
    ],
    ['a renamed glyph', (font) => void (font.glyphs[0].name = 'A.new')]
])('%s: the font shows what is stored, and says so', (_, change) => {
    const engine = open(makeFontWithEverything(), LAYOUTS['layout 2']);
    jest.spyOn(storable, 'toStorableOperations').mockImplementation(
        (operations) => [...operations]
    );
    jest.spyOn(console, 'error').mockImplementation(() => {});
    notStored.length = 0;
    try {
        const next = clone(engine._docView());
        change(next);
        next.names.designer = { dflt: 'Stored' };
        runScript(engine, next);
        expect(notStored).toHaveLength(1);
        expect(firstDifference(modelOf(engine), stored(engine))).toBeNull();
        expect(modelOf(engine).names.designer).toEqual({ dflt: 'Stored' });
        expect(
            historyReplayNoticeMessage('history-replay-blocked', notStored[0])
        ).toMatch(/couldn’t be stored/);
    } finally {
        jest.restoreAllMocks();
        engine.destroy();
    }
});
