#!/usr/bin/env node
/**
 * API Documentation Generator wrapper.
 *
 * Delegates to `scripts/generate-api-docs.py`, which introspects Counterpunch's
 * unified Python Font Object Model (`counterpunch-py/python/counterpunch/model.py`)
 * and writes `API.md` and `documentation/python/06-python-api.md`.
 */

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const pyScript = join(__dirname, 'generate-api-docs.py');

execFileSync('python3', [pyScript], { stdio: 'inherit' });
