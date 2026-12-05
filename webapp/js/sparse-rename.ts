/**
 * Renaming in a cloud font opened with “Load outlines later”: composites and
 * metrics keys that use a glyph live in other glyphs, and only loaded glyphs
 * get their references rewritten. A rename therefore waits until every glyph
 * that uses the renamed ones is loaded.
 */

/** Glyphs that use `oldNames` but are not loaded here (empty when all are). */
export function sparseRenameBlockers(oldNames: Iterable<string>): string[] {
    const engine = window.patchSyncEngine;
    if (!engine?.hasSparseWorkingSet?.()) {
        return [];
    }
    return engine.listSparseWriteBlockers?.([...oldNames]) ?? [];
}

export function sparseRenameBlockedMessage(blockers: string[]): string {
    const shown = blockers.slice(0, 5).join(', ');
    const more = blockers.length > 5 ? ', …' : '';
    return `Renaming has to wait until the glyphs that use it are loaded (${shown}${more}).`;
}

/** Target glyphs in `names` that are not yet resident in a sparse session. */
export function sparseUnhydratedTargets(names: Iterable<string>): string[] {
    const engine = window.patchSyncEngine;
    if (!engine?.hasSparseWorkingSet?.()) {
        return [];
    }
    const font = window.currentFontModel;
    const missing: string[] = [];
    for (const name of new Set(names)) {
        if (!name) {
            continue;
        }
        const resident =
            typeof font?.findGlyph === 'function'
                ? Boolean(font.findGlyph(name))
                : typeof engine.hasGlyphInYDoc === 'function'
                  ? engine.hasGlyphInYDoc(name)
                  : true;
        if (!resident) {
            missing.push(name);
        }
    }
    return missing;
}

/**
 * Load any non-resident target glyphs and every glyph that uses `names`, then
 * return any targets or dependents that remained unloaded.
 */
export async function loadSparseGlyphsAndDependents(
    names: string[]
): Promise<{ missingTargets: string[]; blockers: string[] }> {
    const initialMissing = sparseUnhydratedTargets(names);
    const initialBlockers = sparseRenameBlockers(names);
    if (!initialMissing.length && !initialBlockers.length) {
        return { missingTargets: [], blockers: [] };
    }
    try {
        if (typeof window.fontManager?.ensureSparseHydration === 'function') {
            await window.fontManager.ensureSparseHydration({
                glyphNames: names,
                purpose: 'ui'
            });
        } else {
            await window.cloudPlugin?.ensureSparseHydration?.({
                glyphNames: names,
                purpose: 'ui'
            });
        }
    } catch (error) {
        console.warn('Could not load the glyphs this edit touches', error);
    }
    return {
        missingTargets: sparseUnhydratedTargets(names),
        blockers: sparseRenameBlockers(names)
    };
}

/**
 * Load every glyph that uses `oldNames`, then return the ones still missing
 * (empty when the rename can go ahead).
 */
export async function loadSparseRenameDependents(
    oldNames: string[]
): Promise<string[]> {
    if (!sparseRenameBlockers(oldNames).length) {
        return [];
    }
    const { blockers } = await loadSparseGlyphsAndDependents(oldNames);
    return blockers;
}
