/**
 * Every build writes css/tokens.css again from css/tokens.json, so a colour
 * added to the CSS alone disappears from the app without an error.
 *
 * @jest-environment node
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const webapp = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(webapp, 'css/tokens.css'), 'utf-8');

test('css/tokens.css is what css/tokens.json generates', () => {
    // Its own process: Prettier loads its parsers with a dynamic import,
    // which Jest's module loader refuses.
    const generated = execFileSync(
        process.execPath,
        [
            '-e',
            "require('./scripts/generate-css-tokens.js').buildCss()" +
                '.then((r) => process.stdout.write(r.formattedCss))'
        ],
        { cwd: webapp, encoding: 'utf-8' }
    );
    expect(css).toBe(generated);
});
