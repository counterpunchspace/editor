module.exports = {
    testEnvironment: 'jest-environment-jsdom',
    setupFilesAfterEnv: ['jest-canvas-mock', '<rootDir>/tests/setup.js'],
    transform: {
        '^.+\\.(ts|tsx|js|jsx)': 'babel-jest'
    },
    testMatch: ['**/*.test.js'], // Only run .test.js files, exclude Playwright .spec.ts files
    // bidi-js comes from its sources, which are ES modules.
    transformIgnorePatterns: ['/node_modules/(?!bidi-js/src/)'],
    moduleNameMapper: {
        // CSS imports (e.g. tippy.js/dist/tippy.css) are not executable in Jest
        '\\.css$': '<rootDir>/tests/__mocks__/styleMock.js',
        // Mock WASM modules since they can't be loaded in Jest environment
        '^.+\\.wasm$': '<rootDir>/tests/__mocks__/wasmMock.js',
        '(^|/)wasm-url(\\.ts)?$': '<rootDir>/tests/__mocks__/wasmUrlMock.js',
        '^../wasm-dist/babelfont_fontc_web$':
            '<rootDir>/tests/__mocks__/babelfontWasmMock.js',
        '^\\.\\.\/wasm-dist\/babelfont_fontc_web$':
            '<rootDir>/tests/__mocks__/babelfontWasmMock.js',
        '^\\.\\.\/\\.\\.\\/wasm-dist\/babelfont_fontc_web$':
            '<rootDir>/tests/__mocks__/babelfontWasmMock.js',
        '^\\./charTypes\\.js$': '<rootDir>/js/glyph-canvas/bidi-char-types.ts',
        '^yjs$': '<rootDir>/js/rust-yrs.ts'
    }
};
