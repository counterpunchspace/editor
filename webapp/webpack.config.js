const path = require('path');
const fs = require('fs');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const CopyWebpackPlugin = require('copy-webpack-plugin');
const UnusedWebpackPlugin = require('unused-webpack-plugin');
const webpack = require('webpack');
const { execSync } = require('child_process');
const precacheManifest = require('./scripts/precache-manifest');
const { vendorUrl, vendorCopyPatterns } = require('./scripts/vendor-libraries');
const { PyodidePackagesPlugin } = require('./scripts/pyodide-packages-plugin');

// Pyodide's core and the packages the editor uses ship from our own origin
// under a version-pinned path (see PyodidePackagesPlugin).
const readJsonFile = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const PYODIDE_PACKAGE_DIR = path.dirname(
    require.resolve('pyodide/package.json')
);
const PYODIDE_VERSION = readJsonFile(
    path.join(PYODIDE_PACKAGE_DIR, 'package.json')
).version;
const PLUGIN_CONTRACT_PYODIDE_VERSION = readJsonFile(
    path.join(__dirname, '../plugin-contracts/contracts.json')
).pyodideVersion;
if (PYODIDE_VERSION !== PLUGIN_CONTRACT_PYODIDE_VERSION) {
    throw new Error(
        `npm pyodide ${PYODIDE_VERSION} does not match plugin-contracts pyodideVersion ${PLUGIN_CONTRACT_PYODIDE_VERSION}`
    );
}

class GenerateDocsManifestPlugin {
    apply(compiler) {
        const generate = () => {
            execSync('node ../scripts/generate-documentation-manifest.mjs', {
                cwd: __dirname,
                stdio: 'inherit'
            });
        };
        const documentationSourcesChanged = (watchingCompiler) => {
            const changed = new Set([
                ...(watchingCompiler.modifiedFiles || []),
                ...(watchingCompiler.removedFiles || [])
            ]);
            if (changed.size === 0) {
                return true;
            }
            for (const file of changed) {
                const normalized = String(file).replace(/\\/g, '/');
                if (
                    normalized.includes('/documentation/') &&
                    !normalized.endsWith('/documentation/manifest.json')
                ) {
                    return true;
                }
            }
            return false;
        };

        compiler.hooks.beforeRun.tap('GenerateDocsManifestPlugin', generate);
        compiler.hooks.watchRun.tap(
            'GenerateDocsManifestPlugin',
            (watchingCompiler) => {
                if (documentationSourcesChanged(watchingCompiler)) {
                    generate();
                }
            }
        );
    }
}

// Emits coi-serviceworker.js with the precache manifest filled in. It is
// emitted unminified: Terser folds the placeholder constants into other
// strings, which would hide them from the replacement.
class PrecacheManifestPlugin {
    apply(compiler) {
        const workerPath = path.join(
            __dirname,
            precacheManifest.SERVICE_WORKER_ASSET
        );
        compiler.hooks.thisCompilation.tap(
            'PrecacheManifestPlugin',
            (compilation) => {
                compilation.fileDependencies.add(workerPath);
                compilation.hooks.processAssets.tap(
                    {
                        name: 'PrecacheManifestPlugin',
                        // After minification and real-content hashing, so
                        // the manifest lists final file names and bytes.
                        stage: webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT
                    },
                    () => {
                        const precacheAssets = compilation
                            .getAssets()
                            .filter((asset) =>
                                precacheManifest.isPrecachedAsset(asset.name)
                            );
                        const shell = compilation.getAsset(
                            precacheManifest.SHELL_ASSET
                        );
                        if (!shell) {
                            throw new Error(
                                'PrecacheManifestPlugin needs index.html in the build'
                            );
                        }
                        const buildId = precacheManifest.computeBuildId(
                            precacheAssets.map((asset) => ({
                                name: asset.name,
                                content: asset.source.buffer()
                            }))
                        );
                        const workerSource = precacheManifest.injectManifest(
                            fs.readFileSync(workerPath, 'utf8'),
                            {
                                precacheUrls:
                                    precacheManifest.precacheUrlsFromAssets([
                                        ...precacheAssets.map(
                                            (asset) => asset.name
                                        ),
                                        precacheManifest.SERVICE_WORKER_ASSET
                                    ]),
                                cdnUrls: [
                                    ...precacheManifest.vendorUrlsFromHtml(
                                        shell.source.source().toString()
                                    ),
                                    // The Pyodide core and micropip.
                                    ...precacheManifest.pinnedUrlsFromAssets(
                                        compilation
                                            .getAssets()
                                            .map((asset) => asset.name)
                                    )
                                ],
                                buildId
                            }
                        );
                        compilation.emitAsset(
                            precacheManifest.SERVICE_WORKER_ASSET,
                            new webpack.sources.RawSource(workerSource),
                            { minimized: true }
                        );
                        if (
                            compilation.getAsset(
                                precacheManifest.BUILD_INFO_ASSET
                            )
                        ) {
                            compilation.updateAsset(
                                precacheManifest.BUILD_INFO_ASSET,
                                new webpack.sources.RawSource(
                                    JSON.stringify({
                                        commit: BUILD_HASH_FULL,
                                        version: EDITOR_VERSION,
                                        buildId
                                    }) + '\n'
                                )
                            );
                        }
                    }
                );
            }
        );
    }
}

// Get version from environment variable, package.json, or default to development
const packageJson = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')
);
const EDITOR_VERSION =
    process.env.EDITOR_VERSION || packageJson.version + '-dev';

// A worktree has worktree-config.json, with the ports of its own editor and
// website dev servers. The main checkout has none and uses the defaults.
const WORKTREE_CONFIG_PATH = path.join(__dirname, 'worktree-config.json');
let worktreeConfig;
try {
    worktreeConfig = JSON.parse(fs.readFileSync(WORKTREE_CONFIG_PATH, 'utf8'));
} catch (error) {
    if (error.code !== 'ENOENT') {
        throw error;
    }
    worktreeConfig = {};
}
const DEV_PORT = worktreeConfig.port ?? 8000;
const LOCAL_WEBSITE_PORT = String(worktreeConfig.websitePort ?? 8788);
const LOCAL_HTTPS_CERTIFICATE_DIRECTORY = path.join(__dirname, '.local-certs');
const LOCAL_HTTPS_CERTIFICATE_PATH = path.join(
    LOCAL_HTTPS_CERTIFICATE_DIRECTORY,
    'localhost.pem'
);
const LOCAL_HTTPS_KEY_PATH = path.join(
    LOCAL_HTTPS_CERTIFICATE_DIRECTORY,
    'localhost-key.pem'
);
const LOCAL_HTTPS_OPTIONS =
    fs.existsSync(LOCAL_HTTPS_CERTIFICATE_PATH) &&
    fs.existsSync(LOCAL_HTTPS_KEY_PATH)
        ? {
              cert: fs.readFileSync(LOCAL_HTTPS_CERTIFICATE_PATH),
              key: fs.readFileSync(LOCAL_HTTPS_KEY_PATH)
          }
        : undefined;

const resolveGitCommit = () => {
    if (process.env.BUILD_HASH_FULL) {
        return process.env.BUILD_HASH_FULL;
    }

    try {
        return execSync('git rev-parse HEAD', {
            cwd: path.resolve(__dirname, '..'),
            stdio: ['ignore', 'pipe', 'ignore']
        })
            .toString()
            .trim();
    } catch (_error) {
        return 'dev-unknown';
    }
};

const BUILD_HASH_FULL = resolveGitCommit();
const BUILD_HASH_SHORT =
    process.env.BUILD_HASH_SHORT || BUILD_HASH_FULL.substring(0, 12);

// The composed cutover polls this to see which commit a host serves.
class BuildInfoPlugin {
    apply(compiler) {
        compiler.hooks.thisCompilation.tap('BuildInfoPlugin', (compilation) => {
            compilation.hooks.processAssets.tap(
                {
                    name: 'BuildInfoPlugin',
                    stage: webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL
                },
                () => {
                    compilation.emitAsset(
                        precacheManifest.BUILD_INFO_ASSET,
                        new webpack.sources.RawSource(
                            JSON.stringify({
                                commit: BUILD_HASH_FULL,
                                version: EDITOR_VERSION
                            }) + '\n'
                        )
                    );
                }
            );
        });
    }
}

const isProductionBuild = process.env.NODE_ENV === 'production';

module.exports = {
    mode: isProductionBuild ? 'production' : 'development',
    devtool: 'source-map',
    optimization: {
        // Minify even in `webpack serve` so the ~1.2MB development bundle is
        // not parsed/eval'd as a giant unminified script on every reload.
        minimize: true
    },
    entry: {
        'bootstrap': './js/bootstrap.ts',
        'fontc-worker': './js/fontc-worker.ts',
        'glyph-overview': './js/glyph-overview.ts',
        'find-glyph-dialog': './js/find-glyph-dialog.ts',
        'translations': './js/translations.ts',
        'overview-view': './js/overview-view.ts',
        'launcher': './js/launcher/launcher-page.ts',
        'github-login': './js/github/github-login-page.ts'
    },
    output: {
        path: path.resolve(__dirname, 'build'),
        filename: 'js/[name].js',
        // Hashed so a session on an older build can still load its own
        // lazy chunks from the previous cache after another tab updates.
        chunkFilename: 'js/[name].[contenthash].js',
        clean: true
    },
    plugins: [
        new webpack.NormalModuleReplacementPlugin(
            /^\.\/charTypes\.js$/,
            path.join(__dirname, 'js/glyph-canvas/bidi-char-types.ts')
        ),
        new UnusedWebpackPlugin({
            directories: [path.join(__dirname, 'js')],
            exclude: [
                '*.test.js',
                '*.d.ts',
                // Generated protocol bindings include server-only helpers.
                'generated/*.ts',
                'change-bridge*.ts',
                'change-log.ts',
                'window-sync.ts',
                'window-buttons.ts'
            ],
            root: __dirname
        }),
        new GenerateDocsManifestPlugin(),
        new BuildInfoPlugin(),
        new PrecacheManifestPlugin(),
        new PyodidePackagesPlugin({
            pyodideDir: PYODIDE_PACKAGE_DIR,
            version: PYODIDE_VERSION,
            outputDir: `pyodide/v${PYODIDE_VERSION}`,
            cacheDir: path.join(
                __dirname,
                'node_modules',
                '.cache',
                'pyodide-packages',
                `v${PYODIDE_VERSION}`
            )
        }),
        new HtmlWebpackPlugin({
            template: './index.html',
            inject: 'body',
            scriptLoading: 'blocking',
            chunks: ['bootstrap'],
            // Third-party libraries ship under vendor/ (vendor-libraries.js).
            vendorUrl,
            pyodideVersion: PYODIDE_VERSION
        }),
        new HtmlWebpackPlugin({
            template: './launcher.html',
            filename: 'launcher.html',
            inject: 'body',
            chunks: ['launcher']
        }),
        // Where the GitHub sign-in popup ends (github/github-login-page.ts).
        new HtmlWebpackPlugin({
            template: './github-login.html',
            filename: 'github-login.html',
            inject: 'body',
            chunks: ['github-login']
        }),
        new webpack.DefinePlugin({
            'process.env.EDITOR_VERSION': JSON.stringify(EDITOR_VERSION),
            'process.env.BUILD_HASH_FULL': JSON.stringify(BUILD_HASH_FULL),
            'process.env.BUILD_HASH_SHORT': JSON.stringify(BUILD_HASH_SHORT),
            'process.env.LOCAL_WEBSITE_PORT': JSON.stringify(LOCAL_WEBSITE_PORT)
        }),
        new CopyWebpackPlugin({
            patterns: [
                { from: 'css', to: 'css' },
                { from: 'assets', to: 'assets' },
                {
                    from: 'font-destination-bridge.html',
                    to: 'font-destination-bridge.html'
                },
                { from: 'manifest.json', to: 'manifest.json' },
                { from: 'examples', to: 'examples' },
                { from: 'py', to: 'py' },
                { from: 'wheels', to: 'wheels' },
                {
                    from: PYODIDE_PACKAGE_DIR,
                    to: `pyodide/v${PYODIDE_VERSION}`,
                    toType: 'dir',
                    // Ship upstream bytes; never re-minify Pyodide.
                    info: { minimized: true },
                    globOptions: {
                        ignore: [
                            '**/*.map',
                            '**/*.d.ts',
                            '**/*.html',
                            '**/*.md',
                            '**/package.json',
                            '**/pyodide.mjs',
                            // Rewritten by PyodidePackagesPlugin.
                            '**/pyodide-lock.json'
                        ]
                    }
                },
                ...vendorCopyPatterns(),
                { from: 'data', to: 'data' },
                { from: '_headers', to: '_headers', toType: 'file' },
                {
                    from: 'worktree-config.json',
                    to: 'worktree-config.json',
                    noErrorOnMissing: true
                },
                // Handbook documentation for the Agent's tool execution
                {
                    from: path.resolve(__dirname, '../documentation'),
                    to: 'handbook'
                },
                // API.md for the Agent's python_api_docs tool
                {
                    from: path.resolve(__dirname, '../API.md'),
                    to: 'API.md',
                    noErrorOnMissing: true
                }
            ]
        })
    ],
    module: {
        rules: [
            {
                test: /\.tsx?$/,
                use: 'ts-loader',
                exclude: /node_modules/
            },
            {
                test: /\.js$/,
                exclude: /node_modules/,
                use: {
                    loader: 'babel-loader',
                    options: {
                        presets: ['@babel/preset-env']
                    }
                }
            },
            {
                test: /\.css$/,
                use: ['style-loader', 'css-loader']
            }
        ]
    },
    resolve: {
        extensions: ['.tsx', '.ts', '.js']
    },
    watchOptions: {
        ignored: ['**/documentation/manifest.json', '**/webapp/build/**']
    },
    devServer: {
        static: [
            {
                directory: path.join(__dirname, 'build'),
                // Don't watch the build directory - it's webpack's own output
                watch: false
            }
        ],
        port: DEV_PORT,
        server: {
            type: 'https',
            options: LOCAL_HTTPS_OPTIONS
        },
        hot: false,
        liveReload: false,
        client: {
            // The webpack runtime overlay touches `window`, which breaks
            // worker-executed bundles and any shared entry loaded outside the
            // browser main thread.
            overlay: false,
            webSocketURL: {
                hostname: 'localhost',
                pathname: '/ws',
                port: DEV_PORT,
                protocol: 'wss'
            }
        },
        headers: {
            'Cross-Origin-Embedder-Policy': 'require-corp',
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Resource-Policy': 'cross-origin'
        },
        devMiddleware: {
            writeToDisk: true
        },
        setupMiddlewares: (middlewares, devServer) => {
            // Watch tokens.json and regenerate tokens.css on change
            const chokidar = require('chokidar');
            const tokensPath = path.join(__dirname, 'css/tokens.json');
            const watcher = chokidar.watch(tokensPath);

            watcher.on('change', () => {
                console.log('[Tokens] tokens.json changed, regenerating...');
                try {
                    execSync('node scripts/generate-css-tokens.js', {
                        cwd: __dirname,
                        stdio: 'inherit'
                    });
                } catch (e) {
                    console.error('[Tokens] Failed to regenerate:', e.message);
                }
            });

            // Cleanup on server shutdown
            process.on('SIGINT', async () => {
                console.log('\n[Webpack] Shutting down gracefully...');
                await watcher.close();
                process.exit(0);
            });

            return middlewares;
        }
    }
};
