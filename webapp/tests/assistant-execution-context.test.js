const {
    getActiveAssistantPythonExecution,
    isAssistantPythonExecutionActive,
    runAssistantPythonExecution,
    setActiveAssistantPythonExecution
} = require('../js/assistant-execution-context.ts');

describe('assistant execution context', () => {
    afterEach(() => setActiveAssistantPythonExecution(null));

    test('tracks active read-only prompt metadata', () => {
        setActiveAssistantPythonExecution({
            id: 'prompt-1',
            allowFontEdits: false,
            historySummary: null
        });

        expect(isAssistantPythonExecutionActive()).toBe(true);
        expect(getActiveAssistantPythonExecution()?.id).toBe('prompt-1');
        expect(getActiveAssistantPythonExecution()?.allowFontEdits).toBe(false);
    });

    test('tracks editable prompt metadata', () => {
        setActiveAssistantPythonExecution({
            id: 'prompt-2',
            allowFontEdits: true,
            historySummary: 'Adjust the width'
        });

        expect(getActiveAssistantPythonExecution()?.allowFontEdits).toBe(true);
    });

    test('serializes assistant Python executions and clears their active context', async () => {
        let releaseFirstExecution;
        const firstExecution = new Promise((resolve) => {
            releaseFirstExecution = resolve;
        });
        const order = [];

        const first = runAssistantPythonExecution(
            {
                id: 'prompt-1',
                allowFontEdits: true,
                historySummary: null
            },
            async () => {
                order.push('first-start');
                await firstExecution;
                order.push('first-finish');
            }
        );
        const second = runAssistantPythonExecution(
            {
                id: 'prompt-2',
                allowFontEdits: true,
                historySummary: null
            },
            async () => {
                order.push('second-start');
            }
        );

        await Promise.resolve();
        expect(order).toEqual(['first-start']);
        releaseFirstExecution();
        await Promise.all([first, second]);

        expect(order).toEqual(['first-start', 'first-finish', 'second-start']);
        expect(isAssistantPythonExecutionActive()).toBe(false);
    });
});
