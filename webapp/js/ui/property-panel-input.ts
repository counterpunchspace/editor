export interface ActivePropertyPanelInputState {
    fieldKey: string;
    selectionStart: number | null;
    selectionEnd: number | null;
}

export function getActivePropertyPanelInputState(
    panel?: HTMLElement | null
): ActivePropertyPanelInputState | null {
    const activeElement = document.activeElement as HTMLElement | null;
    if (
        !activeElement ||
        !(activeElement instanceof HTMLInputElement) ||
        !activeElement.classList.contains('glyph-property-input')
    )
        return null;
    if (panel !== undefined && (!panel || !panel.contains(activeElement)))
        return null;
    const fieldKey = activeElement.dataset.propertyField;
    if (!fieldKey) return null;
    return {
        fieldKey,
        selectionStart: activeElement.selectionStart,
        selectionEnd: activeElement.selectionEnd
    };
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
