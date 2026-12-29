/**
 * The path of `relativePath` below `folder`, without `.` and `..`, or null if
 * it leads above the place `folder` is relative to.
 */
export function resolveRelativePath(
    folder: string,
    relativePath: string
): string | null {
    const parts: string[] = [];
    for (const part of `${folder}/${relativePath}`.split('/')) {
        if (part === '' || part === '.') continue;
        if (part !== '..') parts.push(part);
        else if (parts.pop() === undefined) return null;
    }
    return parts.join('/');
}
