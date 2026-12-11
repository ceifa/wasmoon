import { createHash } from 'node:crypto'
import { copyFile, readFile } from 'node:fs/promises'
import { defineConfig } from 'rolldown'
import pkg from './package.json' with { type: 'json' }

export default defineConfig({
    // The CLI imports the library by package name at run time rather than bundling a second copy.
    input: { index: './src/index.ts', web: './src/web.ts', cli: './src/cli.js' },
    output: {
        // Each glue must stay its own chunk, so a load fetches only the one its `fs` asks for and a
        // browser bundle leaves the Node-only ones alone.
        dir: 'dist',
        entryFileNames: '[name].js',
        // Named rather than hashed, so package.json's `browser` field can point at the Node ones.
        chunkFileNames: ({ facadeModuleId }) => {
            const glue = /\/build\/(?:(memory-node|host|none)\/)?glue\.js$/.exec(facadeModuleId ?? '')
            if (!glue) {
                throw new Error(`unexpected chunk for ${facadeModuleId}: only the glues are split off`)
            }
            return `glue-${glue[1] ?? 'memory'}.js`
        },
        format: 'esm',
        sourcemap: true,
        // Otherwise rolldown re-prints the already minified glue several KB larger. Classes keep
        // their names, which consumers see in a constructor's `name` and in the console.
        minify: { mangle: { toplevel: true, keepNames: { function: false, class: true } } },
    },
    // node:module is the glue's; the rest is the CLI's, except ./index.js, which the web entry imports
    // instead of carrying its own copy of the library.
    external: ['node:module', 'node:fs', 'node:readline', 'wasmoon', '../package.json', './index.js'],
    plugins: [
        {
            name: 'package-version',
            resolveId(source) {
                if (source === 'package-version') {
                    return 'package-version'
                }
            },
            load(id) {
                if (id === 'package-version') {
                    return `export default '${pkg.version}'`
                }
            },
        },
        {
            // Subresource integrity for the CDN fallback's wasm fetch, so a mismatched wasm fails the
            // fetch instead of instantiating against the wrong glue.
            name: 'wasm-integrity',
            resolveId(source) {
                if (source === 'wasm-integrity') {
                    return 'wasm-integrity'
                }
            },
            async load(id) {
                if (id === 'wasm-integrity') {
                    this.addWatchFile('build/glue.wasm')
                    const digest = createHash('sha256')
                        .update(await readFile('build/glue.wasm'))
                        .digest('base64')
                    return `export default 'sha256-${digest}'`
                }
            },
        },
        {
            // Node builtins are imported behind a runtime check a browser-targeting bundler can't
            // see, so it fails to resolve them. webpack honours this comment; the others use the
            // `browser` field. In generateBundle because minification strips comments after
            // renderChunk. The shifted sourcemap columns only fall inside the glue, whose source is
            // dropped from the map below anyway.
            name: 'annotate-node-imports',
            generateBundle(_options, bundle) {
                for (const chunk of Object.values(bundle)) {
                    if (chunk.type !== 'chunk') {
                        continue
                    }
                    // Any quote style and any whitespace, since the minifier picks both.
                    chunk.code = chunk.code.replace(/import\(\s*(['"`])(node:[^'"`]+)\1\s*\)/g, 'import(/* webpackIgnore: true */ $1$2$1)')
                    const missed = /import\(\s*(?!\/\*)(['"`])node:/.exec(chunk.code)
                    if (missed) {
                        this.error(`${chunk.fileName} ships a node builtin import with no annotation: ${missed[0]}`)
                    }
                }
            },
        },
        {
            // The glue's source is generated and minified, yet would be a tenth of the package.
            name: 'trim-glue-sourcemaps',
            generateBundle(_options, bundle) {
                // Edits the emitted map asset: `chunk.map` is a snapshot of the Rust side and
                // mutating it does not carry over.
                let trimmed = 0
                for (const chunk of Object.values(bundle)) {
                    const map = bundle[`${chunk.fileName}.map`]
                    if (chunk.type !== 'chunk' || map?.type !== 'asset') {
                        continue
                    }
                    const parsed = JSON.parse(map.source as string)
                    const index = parsed.sources.findIndex((source: string) => source?.endsWith('glue.js'))
                    if (index < 0) {
                        continue
                    }

                    if (parsed.sources.length === 1) {
                        // A glue-only chunk: its map would lead only to unpublished source, so drop it.
                        delete bundle[`${chunk.fileName}.map`]
                        chunk.code = chunk.code.replace(/\n?\/\/# sourceMappingURL=.*$/, '\n')
                        trimmed++
                        continue
                    }

                    if (!parsed.sourcesContent?.[index]) {
                        // A silent miss would put the 85 KB back into every published package.
                        this.error(`${map.fileName} maps a glue but carries no source to drop`)
                    }
                    // Our own sources share this map, so only the glue's content goes.
                    parsed.sourcesContent[index] = null
                    map.source = JSON.stringify(parsed)
                    trimmed++
                }
                // One per glue.
                if (trimmed !== 4) {
                    this.error(`expected to trim the glue out of 4 sourcemaps, trimmed ${trimmed}`)
                }
            },
        },
        {
            name: 'copy-glue-wasm',
            async writeBundle() {
                await copyFile('build/glue.wasm', 'dist/glue.wasm')
            },
        },
    ],
})
