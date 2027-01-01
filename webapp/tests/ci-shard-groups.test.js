/**
 * @jest-environment node
 */
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const webappRoot = path.resolve(__dirname, '..');

// ci-shard.mjs refuses to run any group while one spec file has none. In CI
// that shows only after the staging deploy, and then fails every cloud job.
describe('CI Playwright groups', () => {
    test.each([
        ['chromium', 'skills', {}],
        [
            'cloud-collab',
            'lifecycle',
            { CLOUD_COLLAB_E2E: '1', CLOUD_COLLAB_REMOTE: '1' }
        ]
    ])(
        'every %s spec file is in exactly one group',
        (project, group, extraEnv) => {
            // Playwright refuses to load specs when it sees a Jest worker.
            const env = { ...process.env, ...extraEnv };
            delete env.JEST_WORKER_ID;
            delete env.NODE_ENV;
            const result = spawnSync(
                process.execPath,
                [
                    'scripts/ci-shard.mjs',
                    '--project',
                    project,
                    '--group',
                    group
                ],
                {
                    cwd: webappRoot,
                    encoding: 'utf8',
                    env
                }
            );
            expect(result.stderr).toBe('');
            expect(result.status).toBe(0);
            expect(result.stdout).toMatch(/^tests\/.+\.spec\.ts\n/);
        },
        60_000
    );
});
