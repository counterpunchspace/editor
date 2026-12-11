#!/usr/bin/env node
/**
 * Runs the environment-agnostic Python API contract suite inside Pyodide
 * against the live `babelfont-model.ts` stack (Phase 0 baseline).
 *
 * Usage:
 *   node tests/python-api-contract/run_pyodide_baseline.mjs [--url https://localhost:8000]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const editorRoot = path.resolve(__dirname, '../..');
const require = createRequire(path.join(editorRoot, 'webapp/package.json'));
const { chromium } = require('@playwright/test');

const urlArgIndex = process.argv.indexOf('--url');
const baseUrl =
    urlArgIndex !== -1 && process.argv[urlArgIndex + 1]
        ? process.argv[urlArgIndex + 1]
        : 'https://localhost:8000';

const pyFiles = fs
    .readdirSync(__dirname)
    .filter((f) => f.endsWith('.py'))
    .sort()
    .map((name) => ({
        name,
        content: fs.readFileSync(path.join(__dirname, name), 'utf8')
    }));

const browser = await chromium.launch({ headless: true });
try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();

    page.on('pageerror', (err) => {
        console.error('[PageError]', err.message);
    });

    const targetUrl = `${baseUrl.replace(/\/$/, '')}/?test=true`;
    console.log(`Opening ${targetUrl} ...`);
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

    console.log('Waiting for Pyodide and FontEditor readiness ...');
    await page.waitForFunction(
        () => {
            const win = window;
            return (
                win.__fontEditorReadyState === 'ready' &&
                typeof win.pyodide?.runPythonAsync === 'function' &&
                win.pyodide?.__counterpunchPythonExecutionWrapperInstalled === true &&
                !!win.currentFontModel
            );
        },
        null,
        { timeout: 180000 }
    );

    const reportJson = await page.evaluate(async (files) => {
        const win = window;
        const py = win.pyodide;
        const suiteDir = '/tmp/cp_python_api_contract';
        py.FS.mkdirTree(suiteDir);
        for (const f of files) {
            py.FS.writeFile(`${suiteDir}/${f.name}`, f.content, { encoding: 'utf8' });
        }

        const driver = `
import json, sys
if "${suiteDir}" not in sys.path:
    sys.path.insert(0, "${suiteDir}")

import js
from conftest import ContractBackend
from runner import run_all_json

def _make_font_from_dict(data_dict):
    font_cls = js.window.currentFontModel.constructor
    js_font = font_cls.fromJSONString(json.dumps(data_dict))
    return _as_model_proxy(js_font)

backend = ContractBackend(
    name="pyodide+babelfont-model.ts",
    make_font_from_dict=_make_font_from_dict,
    capabilities={
        "cow_copy": False,
        "compile": False,
        "shape": False,
        "eager_recompose_all_edits": False,
    },
)
run_all_json(backend)
`;
        // Bypass the editor's post-execution snapshot diff wrapper and detach
        // the open Fustat PatchSyncEngine for isolated in-memory contract font
        // instances created via Font.fromJSONString.
        const runFn = py._originalRunPythonAsync
            ? py._originalRunPythonAsync.bind(py)
            : py.runPythonAsync.bind(py);
        const savedBridge = win.patchSyncEngine;
        const savedLegacyBridge = win.changeBridge;
        win.patchSyncEngine = null;
        win.changeBridge = null;
        try {
            return await runFn(driver);
        } finally {
            win.patchSyncEngine = savedBridge;
            win.changeBridge = savedLegacyBridge;
        }
    }, pyFiles);

    const report = JSON.parse(reportJson);
    console.log(
        `\nBackend: ${report.backend} — ${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped (${report.total} total)\n`
    );
    for (const r of report.results) {
        const icon = r.status === 'passed' ? 'PASS' : r.status === 'skipped' ? 'SKIP' : 'FAIL';
        const extra = r.reason ? ` (${r.reason})` : r.error ? ` — ${r.error}` : '';
        console.log(`  [${icon}] ${r.name}${extra}`);
        if (r.traceback) {
            console.log(
                r.traceback
                    .split('\n')
                    .map((line) => `        ${line}`)
                    .join('\n')
            );
        }
    }

    if (report.failed > 0) {
        process.exitCode = 1;
    }
} finally {
    await browser.close();
}
