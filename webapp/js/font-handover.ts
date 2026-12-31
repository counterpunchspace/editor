// The font a linked window kept before it reloaded as the main window, ready
// to open in place of what its file holds.

import { setPendingCloudBridgeBootstrap } from './cloud-bridge-bootstrap';
import { CloudDocumentSet } from './filesystem-plugins/cloud-document-set';
import { catalogFromCoreJson } from './filesystem-plugins/cloud-glyph-catalog';
import type { LocalSparseBootstrapPayload } from './local-sparse-hydrator';
import type { FontHandover } from './main-takeover';

type JsonRecord = Record<string, unknown>;
export type LocalSparseFont = {
    bootstrap: LocalSparseBootstrapPayload;
    initialGlyphs: JsonRecord[];
};

export type HandedOverFont = {
    fontData: JsonRecord & { glyphs: JsonRecord[] };
    /** Whether it has every glyph: a large font loads them only as needed. */
    isComplete: boolean;
};

export function readFontHandover({ documents }: FontHandover): HandedOverFont {
    const documentSet = new CloudDocumentSet();
    try {
        for (const { documentId, bytes } of documents)
            documentSet.applyRemoteUpdate(documentId, bytes);
        const fontData = documentSet.assembleFontJson();
        const order = fontData.glyphOrder as string[] | undefined;
        const names = order && new Set(order);
        const catalog = catalogFromCoreJson(fontData)?.glyphCatalog;
        // A deleted glyph’s document can still be there.
        const glyphs = (fontData.glyphs as JsonRecord[]).filter(
            ({ id, name }) =>
                typeof name === 'string' &&
                names?.has(name) !== false &&
                catalog?.[String(id)]?.deleted !== true
        );
        return {
            fontData: { ...fontData, glyphs },
            isComplete: !names || glyphs.length === names.size
        };
    } finally {
        documentSet.destroy();
    }
}

/**
 * The `fontLoaded` detail that opens the handed-over font. `fromFile` is the
 * font’s file, opened sparse: it still has the glyphs that weren’t loaded.
 */
export function fontHandoverDetail(
    handover: FontHandover,
    { fontData, isComplete }: HandedOverFont,
    fromFile?: LocalSparseFont
): JsonRecord {
    setPendingCloudBridgeBootstrap({
        documents: handover.documents,
        changeLog: handover.changeLog
    });
    return {
        babelfontJson: '',
        handoverId: handover.id,
        ...(fromFile && !isComplete
            ? { localSparse: mergeIntoSparseFont(fromFile.bootstrap, fontData) }
            : { babelfontData: fontData })
    };
}

/** The file’s glyphs under the ids that they have in the documents. */
function mergeIntoSparseFont(
    bootstrap: LocalSparseBootstrapPayload,
    fontData: HandedOverFont['fontData']
): LocalSparseFont {
    const owned = catalogFromCoreJson(fontData);
    if (!owned) throw new Error('The font’s list of glyphs is missing.');
    const live = Object.entries(owned.glyphCatalog).filter(
        ([, { deleted }]) => deleted !== true
    );
    return {
        bootstrap: {
            ...bootstrap,
            coreData: fontData,
            glyphOrder: fontData.glyphOrder as string[],
            glyphCatalog: owned.glyphCatalog,
            codepointIndex: owned.codepointIndex,
            glyphIdByName: new Map(live.map(([id, { name }]) => [name, id])),
            glyphNameById: new Map(live.map(([id, { name }]) => [id, name]))
        },
        initialGlyphs: fontData.glyphs
    };
}
