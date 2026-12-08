/**
 * @jest-environment jsdom
 */

// Mock script for lazy loader
const lazyLoaderScript = `
(function () {
    'use strict';

    const installedPackages = new Set();
    const lazyPackages = {
        matplotlib: 'matplotlib',
        numpy: 'numpy',
        pandas: 'pandas'
    };
    const installingPackages = new Set();

    function detectRequiredPackages(code) {
        const required = [];

        for (const [packageName, pipName] of Object.entries(lazyPackages)) {
            if (installedPackages.has(packageName) || installingPackages.has(packageName)) {
                continue;
            }

            const importPatterns = [
                new RegExp(\`^\\\\s*import\\\\s+\${packageName}(?:\\\\s|$|\\\\.)\`, 'm'),
                new RegExp(\`^\\\\s*from\\\\s+\${packageName}(?:\\\\s|\\\\.)\`,'m')
            ];

            if (importPatterns.some(pattern => pattern.test(code))) {
                required.push(pipName);
            }
        }

        return required;
    }

    window._testLazyLoader = {
        detectRequiredPackages,
        installedPackages,
        installingPackages
    };
})();
`;

describe('Python Package Lazy Loader', () => {
    beforeEach(() => {
        // Inject the lazy loader script
        eval(lazyLoaderScript);
    });

    test('detects matplotlib import', () => {
        const code = 'import matplotlib.pyplot as plt';
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).toContain('matplotlib');
    });

    test('detects numpy from import', () => {
        const code = 'from numpy import array';
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).toContain('numpy');
    });

    test('detects pandas import', () => {
        const code = 'import pandas as pd';
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).toContain('pandas');
    });

    test('detects multiple packages', () => {
        const code = `
import numpy as np
import pandas as pd
        `;
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).toContain('numpy');
        expect(required).toContain('pandas');
        expect(required).toHaveLength(2);
    });

    test('skips already installed packages', () => {
        window._testLazyLoader.installedPackages.add('numpy');
        const code = 'import numpy as np';
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).not.toContain('numpy');
        expect(required).toHaveLength(0);
    });

    test('skips currently installing packages', () => {
        window._testLazyLoader.installingPackages.add('matplotlib');
        const code = 'import matplotlib.pyplot as plt';
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).not.toContain('matplotlib');
        expect(required).toHaveLength(0);
    });

    test('ignores non-lazy packages', () => {
        const code = 'import os\\nimport sys';
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).toHaveLength(0);
    });

    test('detects matplotlib submodule imports', () => {
        const code = 'import matplotlib.pyplot';
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).toContain('matplotlib');
    });

    test('detects from matplotlib.pyplot import', () => {
        const code = 'from matplotlib.pyplot import plot';
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).toContain('matplotlib');
    });

    test('handles indented imports', () => {
        const code = `
def test():
    import numpy as np
        `;
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).toContain('numpy');
    });

    test('ignores comments with package names', () => {
        const code = '# import matplotlib\\nprint("hello")';
        const required = window._testLazyLoader.detectRequiredPackages(code);
        expect(required).toHaveLength(0);
    });
});

describe('Python Package Lazy Loader beforePythonExecution hook ordering', () => {
    afterEach(() => {
        delete window.pyodide;
        delete window.beforePythonExecution;
        delete window.updateLoadingStatus;
        delete window.glyphOverviewFilterManager;
        jest.restoreAllMocks();
    });

    test('runs installPackages before existingBeforeHook and preserves its return value', async () => {
        jest.resetModules();
        const callOrder = [];
        const expectedContext = { beforeFontDataJson: '{"upm":1000}' };
        const existingBeforeHook = jest.fn(async () => {
            callOrder.push('existingBeforeHook');
            return expectedContext;
        });

        window.pyodide = {
            _originalRunPythonAsync: jest.fn(async (pyCode) => {
                callOrder.push('installPackages');
                expect(pyCode).toContain("micropip.install('numpy')");
            })
        };
        window.beforePythonExecution = existingBeforeHook;

        require('../js/python-package-lazy-loader');

        const result = await window.beforePythonExecution(
            'import numpy as np\nprint(np.array([1, 2]))'
        );

        expect(callOrder).toEqual(['installPackages', 'existingBeforeHook']);
        expect(existingBeforeHook).toHaveBeenCalledTimes(1);
        expect(result).toBe(expectedContext);
    });

    test('does not call existingBeforeHook when micropip.install rejects', async () => {
        jest.resetModules();
        const existingBeforeHook = jest.fn(async () => ({
            beforeFontDataJson: '{"upm":1000}'
        }));
        const installError = new Error('NetworkError: offline');

        window.pyodide = {
            _originalRunPythonAsync: jest.fn(async () => {
                throw installError;
            })
        };
        window.beforePythonExecution = existingBeforeHook;

        jest.spyOn(console, 'error').mockImplementation(() => {});

        require('../js/python-package-lazy-loader');

        await expect(
            window.beforePythonExecution('import pandas as pd')
        ).rejects.toThrow('NetworkError: offline');

        expect(existingBeforeHook).not.toHaveBeenCalled();
    });
});
