#!/usr/bin/env node
/**
 * Resolve and optionally stamp the PyPI (PEP 440) + Cargo (SemVer) version for
 * `counterpunch-py` from a Counterpunch release tag.
 *
 * Rules:
 *  - Services-only tags (`*+s.*`) -> `should_publish=false`
 *  - Production tags (`vX.Y.Z`)   -> PEP 440 `X.Y.Z`, Cargo `X.Y.Z`, `is_prerelease=false`
 *  - Preview tags (`v0.0.N-pre.*` or `v0.0.N-preview.*`):
 *      Uses the latest stable `vX.Y.Z` tag in git history, bumps patch (`X.Y.(Z+1)`),
 *      and appends `.devN` (PEP 440) / `-dev.N` (Cargo) so that:
 *        X.Y.Z < X.Y.(Z+1).devN < X.Y.(Z+1).dev(N+1) < X.Y.(Z+1)
 *      This guarantees `pip install --pre --upgrade counterpunch` always upgrades
 *      to the newest preview and `pip install counterpunch` stays on stable.
 *
 * Usage:
 *   node scripts/stamp-pypi-version.mjs <tag> [--apply] [--github-output]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const editorRoot = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const tag = args.find((a) => !a.startsWith('--')) || '';
const apply = args.includes('--apply');
const writeGhOutput = args.includes('--github-output');

function emit(outputs) {
    for (const [k, v] of Object.entries(outputs)) {
        console.log(`${k}=${v}`);
    }
    if (writeGhOutput && process.env.GITHUB_OUTPUT) {
        const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`, 'utf8');
    }
}

if (!tag) {
    console.error('Usage: node scripts/stamp-pypi-version.mjs <tag> [--apply] [--github-output]');
    process.exit(1);
}

if (tag.includes('+s.')) {
    emit({
        should_publish: 'false',
        is_prerelease: 'false',
        pep440_version: '',
        cargo_version: ''
    });
    process.exit(0);
}

function latestStableVersion() {
    const raw = execFileSync('git', ['tag', '-l', 'v*'], {
        cwd: editorRoot,
        encoding: 'utf8'
    });
    const stable = raw
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => /^v\d+\.\d+\.\d+$/.test(s))
        .map((s) => {
            const [maj, min, pat] = s.slice(1).split('.').map(Number);
            return { maj, min, pat };
        })
        .sort((a, b) => a.maj - b.maj || a.min - b.min || a.pat - b.pat);
    return stable.length ? stable[stable.length - 1] : { maj: 0, min: 1, pat: 0 };
}

let pep440Version = '';
let cargoVersion = '';
let isPrerelease = false;

const prodMatch = tag.match(/^v(\d+\.\d+\.\d+)$/);
const preMatch = tag.match(/^v\d+\.\d+\.(\d+)-(?:pre|preview)\.(\d+)$/);

if (prodMatch) {
    pep440Version = prodMatch[1];
    cargoVersion = prodMatch[1];
    isPrerelease = false;
} else if (preMatch) {
    const buildNum = Number(preMatch[1]);
    const latest = latestStableVersion();
    const nextPatch = `${latest.maj}.${latest.min}.${latest.pat + 1}`;
    pep440Version = `${nextPatch}.dev${buildNum}`;
    cargoVersion = `${nextPatch}-dev.${buildNum}`;
    isPrerelease = true;
} else {
    console.error(`Unrecognized release tag format for PyPI: ${tag}`);
    process.exit(1);
}

if (apply) {
    const pyprojectPath = path.join(editorRoot, 'counterpunch-py', 'pyproject.toml');
    const cargoTomlPath = path.join(editorRoot, 'counterpunch-py', 'Cargo.toml');

    const pyproject = fs.readFileSync(pyprojectPath, 'utf8');
    const nextPyproject = pyproject.replace(
        /^version\s*=\s*"[^"]*"/m,
        `version = "${pep440Version}"`
    );
    if (nextPyproject === pyproject && !pyproject.includes(`version = "${pep440Version}"`)) {
        throw new Error(`Failed to update version in ${pyprojectPath}`);
    }
    fs.writeFileSync(pyprojectPath, nextPyproject, 'utf8');

    const cargoToml = fs.readFileSync(cargoTomlPath, 'utf8');
    const nextCargoToml = cargoToml.replace(
        /^version\s*=\s*"[^"]*"/m,
        `version = "${cargoVersion}"`
    );
    if (nextCargoToml === cargoToml && !cargoToml.includes(`version = "${cargoVersion}"`)) {
        throw new Error(`Failed to update version in ${cargoTomlPath}`);
    }
    fs.writeFileSync(cargoTomlPath, nextCargoToml, 'utf8');
}

emit({
    should_publish: 'true',
    is_prerelease: isPrerelease ? 'true' : 'false',
    pep440_version: pep440Version,
    cargo_version: cargoVersion
});
