/** Thrown when a component would make a glyph contain itself. */
export class ComponentCycleError extends Error {
    constructor(glyphName: string, reference: string) {
        super(
            glyphName === reference
                ? `“${glyphName}” can’t be a component of itself.`
                : `“${reference}” can’t be a component of “${glyphName}”, because “${reference}” already uses “${glyphName}”.`
        );
        this.name = 'ComponentCycleError';
    }
}

/**
 * Refuse a local edit that puts `reference` into `glyphName` when that makes
 * a loop: the compiler never finishes such a glyph. Walks only the glyphs
 * below `reference`. Data from files, undo and collaborators is not checked.
 */
export function assertNoComponentCycle(
    glyphName: string,
    reference: string,
    componentNamesOf: (glyphName: string) => Iterable<string>
): void {
    // A Set also iterates over the names added while it is walked.
    const visited = new Set([reference]);
    for (const name of visited) {
        if (name === glyphName)
            throw new ComponentCycleError(glyphName, reference);
        for (const component of componentNamesOf(name)) visited.add(component);
    }
}
