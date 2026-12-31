import { PatchSyncEngine } from '../js/patch-sync-engine';
import { Font } from '../js/babelfont-model';
import { fontCompilation } from '../js/font-compilation';
import '../js/change-bridge-init';

/**
 * CT-129: which glyph a component’s name stands for can change without any
 * change to the composite: a collaborator’s rename arrives in several
 * documents, and font-core’s packet alone moves the name. The composite’s
 * overview tile has to be drawn again each time, or it keeps the outline
 * without its base for good.
 */

const component = (reference) => ({
    reference,
    transform: { translate: [0, 0], rotation: 0, scale: [1, 1], skew: [0, 0] }
});

function glyph(name, shapes = []) {
    return {
        id: `id-${name}`,
        name,
        category: 'Base',
        codepoints: [],
        exported: true,
        layers: [
            {
                id: 'M1',
                master: { type: 'DefaultForMaster', master: 'M1' },
                width: 290,
                shapes,
                anchors: [],
                guides: []
            }
        ]
    };
}

const fontData = () => ({
    upm: 1000,
    axes: [],
    masters: [{ id: 'M1', name: 'Regular', location: {} }],
    glyphs: [
        glyph('idotless'),
        glyph('i', [component('idotless')]),
        glyph('unrelated')
    ],
    glyphOrder: ['idotless', 'i', 'unrelated'],
    first_kern_groups: { stem: ['idotless'] },
    second_kern_groups: {}
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe('overview tiles of composites whose base changes its name', () => {
    let saved;
    let author;
    let here;
    let packets;
    let redrawn;
    const onGlyphChanged = (event) =>
        redrawn.push(...(event.detail.glyphNames ?? [event.detail.glyphName]));

    beforeEach(() => {
        saved = {
            fontManager: window.fontManager,
            patchSyncEngine: window.patchSyncEngine,
            currentFontModel: window.currentFontModel
        };
        jest.spyOn(
            fontCompilation,
            'scheduleReplaceWorkerDocument'
        ).mockImplementation(() => {});
        jest.spyOn(
            fontCompilation,
            'awaitWorkerDocumentReadyForCompile'
        ).mockResolvedValue(undefined);

        for (const seed of ['seedWorkerDocumentSet', 'seedWorkerYDocFromState'])
            jest.spyOn(fontCompilation, seed).mockResolvedValue(undefined);

        const babelfontData = fontData();
        window.fontManager = {
            currentFont: {
                babelfontData,
                fontModel: null,
                compileRequestVersion: 1,
                documentState: {
                    changeVersion: 1,
                    changes: { recordEntries: () => {} }
                },
                markDirty: () => {},
                requestRecompileWithoutDataChange: () => {}
            },
            updateDirtyIndicator: async () => {},
            clearEditingCompileContext: () => {},
            clearPendingFusedPreviewOverlay: () => {}
        };
        window.dispatchEvent(
            new CustomEvent('fontModelReady', {
                detail: { babelfontData, path: 'base-name.babelfont' }
            })
        );
        here = window.patchSyncEngine;
        author = new PatchSyncEngine('author');
        author.setFontJson(fontData());
        author.applyDocumentSetState(here.encodeDocumentSet());

        packets = [];
        author.onLocalUpdate((update, message, entries, documentId) =>
            packets.push({ update, message, entries, documentId })
        );
        redrawn = [];
        window.addEventListener('glyphChanged', onGlyphChanged);
    });

    afterEach(() => {
        window.removeEventListener('glyphChanged', onGlyphChanged);
        author.destroy();
        here.destroy();
        Object.assign(window, saved);
        jest.restoreAllMocks();
    });

    const authorDoes = (action) => {
        packets.length = 0;
        const engine = window.patchSyncEngine;
        window.patchSyncEngine = author;
        try {
            action();
        } finally {
            window.patchSyncEngine = engine;
        }
        const core = packets.find((p) => p.documentId === 'font-core');
        expect(core).toBeDefined();
        return core;
    };
    const receiveCore = ({ update, message, entries }) =>
        here.applyRemoteUpdate(update, entries, [message], 'font-core', {
            fromCollaborator: true
        });
    const catchUp = (name) => {
        const id = author.glyphDocumentIdForName(name);
        here.applyDocumentCatchUp(id, author.encodeDocumentState(id));
    };
    const names = () => here.getFontJsonSnapshot().glyphs.map((g) => g.name);

    test.each([
        ['its packet', (undo) => receiveCore(undo)],
        [
            'a catch-up of font-core',
            () =>
                here.applyDocumentCatchUp(
                    'font-core',
                    author.encodeDocumentState('font-core')
                )
        ]
    ])(
        'a rename whose undo arrives after the glyphs, in %s',
        async (_name, receiveUndo) => {
            const rename = authorDoes(() =>
                Font.fromData(author.getFontJsonSnapshot()).renameGlyphs(
                    new Map([['idotless', 'idotless.tmp']])
                )
            );
            const undo = authorDoes(() => author.undo());

            catchUp('idotless');
            receiveCore(rename);
            catchUp('i');
            await settle();
            // Font-core is one step behind: the component of “i” finds no glyph.
            expect(names()).toContain('idotless.tmp');
            redrawn.length = 0;

            receiveUndo(undo);
            await settle();
            expect(names()).toContain('idotless');
            expect(redrawn).toContain('i');
            expect(redrawn).not.toContain('unrelated');
        }
    );

    // These two worked before CT-129.
    test('still redrawn: a base glyph deleted and restored, with its packets alone', async () => {
        const all = [];
        author.onLocalUpdate((update, message, entries, documentId) =>
            all.push({ update, message, entries, documentId })
        );
        const receiveAll = async () => {
            redrawn.length = 0;
            // One document at a time, as the rooms deliver them.
            for (const { update, message, entries, documentId } of all.splice(
                0
            ))
                here.applyRemoteUpdate(update, entries, [message], documentId, {
                    fromCollaborator: true
                });
            await settle();
        };
        authorDoes(() =>
            Font.fromData(author.getFontJsonSnapshot()).removeGlyph('idotless')
        );
        await receiveAll();
        expect(names()).not.toContain('idotless');
        expect(redrawn).toContain('i');
        expect(redrawn).not.toContain('unrelated');

        authorDoes(() => author.undo());
        await receiveAll();
        expect(names()).toContain('idotless');
        expect(redrawn).toContain('i');
        expect(redrawn).not.toContain('unrelated');
    });

    test('still redrawn: a base glyph deleted while this window was away', async () => {
        const base = author.glyphDocumentIdForName('idotless');
        authorDoes(() =>
            Font.fromData(author.getFontJsonSnapshot()).removeGlyph('idotless')
        );
        // Reconnecting fetches whole documents; no packet describes them.
        const documents = author
            .encodeDocumentSet()
            .map(({ documentId }) => documentId)
            .filter((id) => !id.startsWith('glyph:'));
        for (const id of [base, ...documents])
            here.applyDocumentCatchUp(id, author.encodeDocumentState(id));
        await settle();
        expect(names()).not.toContain('idotless');
        expect(redrawn).toContain('i');
        expect(redrawn).not.toContain('unrelated');
    });

    test('a packet that moves no name redraws no composite', async () => {
        const kerning = authorDoes(() =>
            author.recordChange(
                ['first_kern_groups'],
                'stem',
                ['idotless'],
                ['idotless', 'unrelated']
            )
        );
        receiveCore(kerning);
        await settle();
        expect(redrawn).toEqual([]);
    });
});
