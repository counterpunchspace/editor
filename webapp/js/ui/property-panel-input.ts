export interface ActivePropertyPanelInputState {
    fieldKey: string;
    selectionStart: number | null;
    selectionEnd: number | null;
}

export function restoreActivePropertyPanelInput(
    panel: HTMLElement | null,
    activeInputState: ActivePropertyPanelInputState | null
): void {
    if (!activeInputState || !panel) {
        return;
    }

    const replacementInput = panel.querySelector(
        `.glyph-property-input[data-property-field="${activeInputState.fieldKey}"]`
    ) as HTMLInputElement | null;
    if (!replacementInput || replacementInput.disabled) {
        return;
    }

    replacementInput.focus();
    const valueLength = replacementInput.value.length;
    const selectionStart = Math.max(
        0,
        Math.min(activeInputState.selectionStart ?? valueLength, valueLength)
    );
    const selectionEnd = Math.max(
        selectionStart,
        Math.min(activeInputState.selectionEnd ?? valueLength, valueLength)
    );
    replacementInput.setSelectionRange(selectionStart, selectionEnd);
}
