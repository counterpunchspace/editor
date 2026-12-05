// The glyph name index is rebuilt from the glyph documents a window holds.
// A deleted glyph's document can stay resident a while, still named; it
// must not take the name back from a glyph added again under that name.

const { PatchSyncEngine } = require('../js/patch-sync-engine');
const {
    applyCloudOwnedData
} = require('../js/filesystem-plugins/cloud-glyph-catalog');

function engineWith(names) {
    const fontJson = {
        upm: 1000,
        masters: [{ id: 'm1', name: { dflt: 'Regular' }, location: {} }],
        glyphs: names.map((name) => ({ name, category: 'Base', layers: [] }))
    };
    applyCloudOwnedData(fontJson);
    const engine = new PatchSyncEngine('name-index');
    engine.initFromJson(fontJson);
    const json = engine.getFontJsonSnapshot();
    const idOf = (name) => json.glyphs.find((glyph) => glyph.name === name).id;
    return { engine, json, idOf };
}

test('a deleted glyph’s resident document does not take its name back', () => {
    const { engine, json, idOf } = engineWith(['A', 'fuzz.renamed']);
    const deletedId = idOf('fuzz.renamed');
    json.glyphCatalog[deletedId].deleted = true;
    engine._rebuildGlyphNameIndexFromDocs();
    expect(engine._glyphIdByName.has('fuzz.renamed')).toBe(false);
    expect(engine._glyphIdByName.get('A')).toBe(idOf('A'));
});

test('a glyph added again under a deleted glyph’s name keeps the name', () => {
    const { engine, json, idOf } = engineWith(['fuzz.renamed', 'fuzz.again']);
    const oldId = idOf('fuzz.renamed');
    const newId = idOf('fuzz.again');
    // The new glyph took the name; the old one is deleted but resident.
    engine
        .getGlyphShardState(newId)
        .doc.getMap('glyph')
        .set('name', 'fuzz.renamed');
    json.glyphCatalog[newId].name = 'fuzz.renamed';
    json.glyphCatalog[oldId].deleted = true;
    engine._rebuildGlyphNameIndexFromDocs();
    expect(engine._glyphIdByName.get('fuzz.renamed')).toBe(newId);
    // Even before the catalog marks the old one deleted, the catalog's
    // glyph for the name wins over a stale document.
    delete json.glyphCatalog[oldId].deleted;
    engine._rebuildGlyphNameIndexFromDocs();
    expect(engine._glyphIdByName.get('fuzz.renamed')).toBe(newId);
});

test('a catalog tombstone that arrives after the glyph was indexed frees its name', () => {
    const { engine, json, idOf } = engineWith(['A', 'fuzz.renamed']);
    const deletedId = idOf('fuzz.renamed');
    expect(engine._glyphIdByName.get('fuzz.renamed')).toBe(deletedId);
    json.glyphCatalog[deletedId].deleted = true;
    engine._dropDeletedGlyphNamesFromIndex();
    expect(engine._glyphIdByName.has('fuzz.renamed')).toBe(false);
    expect(engine._glyphIdByName.get('A')).toBe(idOf('A'));
});

test('an added glyph whose name a delete removed from glyphOrder before it applied goes back in', () => {
    const { engine, json } = engineWith(['A', 'fuzz.renamed', 'B']);
    const glyphOrder = engine.fontMap.get('glyphOrder');
    const names = () => glyphOrder.toArray().map(String);
    // The add found the name listed and queued no glyphOrder change; the
    // delete's removal of the old entry landed before the add applied.
    glyphOrder.delete(names().indexOf('fuzz.renamed'), 1);
    expect(json.glyphs.map((glyph) => glyph.name)).toContain('fuzz.renamed');
    engine._renewGlyphOrderEntry('fuzz.renamed');
    expect(names()).toEqual(['A', 'fuzz.renamed', 'B']);
    // Listed already: the entry is renewed in place.
    engine._renewGlyphOrderEntry('fuzz.renamed');
    expect(names()).toEqual(['A', 'fuzz.renamed', 'B']);
    // Not in the model: nothing to put back.
    engine._renewGlyphOrderEntry('missing');
    expect(names()).toEqual(['A', 'fuzz.renamed', 'B']);
});

test('incremental name index sync prefers the glyph shard’s new name over a stale catalog name', () => {
    const { engine, json, idOf } = engineWith(['A', 'fuzz.old']);
    const glyphId = idOf('fuzz.old');
    const doc = engine.getGlyphShardState(glyphId)?.doc;

    // Remote rename catch-up updates the glyph shard before catalog:2 arrives.
    doc.getMap('glyph').set('name', 'fuzz.new');
    expect(json.glyphCatalog[glyphId].name).toBe('fuzz.old');

    engine._syncSingleGlyphNameIndexFromDoc(glyphId, doc);

    expect(engine._glyphNameById.get(glyphId)).toBe('fuzz.new');
    expect(engine._glyphIdByName.get('fuzz.new')).toBe(glyphId);
    expect(engine._glyphIdByName.has('fuzz.old')).toBe(false);

    // When a shard arrives without a name field, fall back to the catalog name.
    doc.getMap('glyph').delete('name');
    engine._syncSingleGlyphNameIndexFromDoc(glyphId, doc);
    expect(engine._glyphNameById.get(glyphId)).toBe('fuzz.old');
    expect(engine._glyphIdByName.get('fuzz.old')).toBe(glyphId);
});

test('renameGlyphs in sparse mode preserves evicted glyphs in font-core glyphOrder (PM-232)', () => {
    const { engine, json, idOf } = engineWith(['A', 'idotless', 'n', 'm', 'p']);
    const keepIds = [idOf('A'), idOf('idotless')];
    engine.beginSparseWorkingSet(keepIds);
    engine.unloadCleanGlyphDocuments(keepIds, { ignorePeers: true });
    // Simulate sparse _fontJson.glyphs containing only resident glyphs while
    // font-core glyphOrder still lists all 5 glyphs.
    json.glyphs = json.glyphs.filter((g) => keepIds.includes(g.id));

    engine.beginTransaction('Rename idotless', null, {
        compileChangeSource: 'model-edit',
        compileEditType: null
    });
    engine.renameGlyphs(
        [{ oldName: 'idotless', newName: 'idotless.tmp' }],
        'Rename idotless'
    );
    engine.endTransaction();

    const orderAfterRename = engine.fontMap
        .get('glyphOrder')
        .toArray()
        .map(String);
    expect(orderAfterRename).toEqual(['A', 'idotless.tmp', 'n', 'm', 'p']);
});
