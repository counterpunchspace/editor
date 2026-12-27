/**
 * Remember which font an edit is for. After an await or a delay, the returned
 * check says whether that font is still open. A remote sync may replace
 * `window.currentFontModel` for the same font, so read the model again then
 * instead of comparing or keeping it.
 */
export function trackOpenFont(): () => boolean {
    const openedFont = window.fontManager?.currentFont;
    return () => window.fontManager?.currentFont === openedFont;
}
