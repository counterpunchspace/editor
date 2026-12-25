// Mock for wasm-url.ts in Jest (CommonJS cannot parse import.meta.url).
module.exports = {
    getBabelfontWasmUrl: () => null
};
