import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { expect } from 'chai'
import { rolldown } from 'rolldown'

const DIST_DIR = fileURLToPath(new URL('../dist', import.meta.url))
const WASM_FILE = join(DIST_DIR, 'glue.wasm')

/**
 * Consumers bundle us through a minifier, so anything in the published bundle that depends on a name
 * surviving breaks in their build and not in ours. These run it against a minified copy.
 */
describe('Bundling', () => {
    let tempDir
    let minified

    before(async function () {
        this.timeout(60_000)
        tempDir = await mkdtemp(join(tmpdir(), 'wasmoon-bundling-'))

        const bundle = await rolldown({
            input: join(DIST_DIR, 'index.js'),
            external: ['node:module'],
        })
        // A directory rather than a single file, because each glue stays a chunk of its own --
        // which is also how a consumer has to bundle us when they target Node.
        await bundle.write({
            dir: tempDir,
            entryFileNames: 'index.js',
            chunkFileNames: '[name]-[hash].js',
            format: 'esm',
            minify: true,
        })
        await bundle.close()

        minified = await import(join(tempDir, 'index.js'))
    })

    after(async () => {
        if (tempDir) {
            await rm(tempDir, { recursive: true, force: true })
        }
    })

    const getMinifiedState = async (config = {}) => {
        const lua = await minified.LuaRuntime.load({ wasmFile: WASM_FILE })
        return lua.createState({ inject: true, ...config })
    }

    it('the published Node-only glues are the ones the browser field stubs out', async () => {
        // The names live in three places that nothing else connects: rolldown's chunkFileNames, the
        // `browser` field, and the imports in module.ts. A rename in one of them would either ship
        // a node-only glue into browser bundles or break Node features, both of them quietly.
        const pkg = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
        const stubbed = Object.keys(pkg.browser)
            .filter((key) => key.includes('glue'))
            .sort()

        expect(stubbed).to.be.deep.equal(['./dist/glue-host.js', './dist/glue-memory-node.js'])
        const index = await readFile(join(DIST_DIR, 'index.js'), 'utf8')
        for (const key of stubbed) {
            expect(pkg.browser[key]).to.be.false
            expect(join(DIST_DIR, key.replace('./dist/', ''))).to.satisfy(existsSync)
            expect(index).to.include(key.replace('./dist/', './'))
        }
        // Browser glues must stay free of Node builtins and NODEFS.
        for (const webGlue of ['glue-memory.js', 'glue-none.js']) {
            const code = await readFile(join(DIST_DIR, webGlue), 'utf8')
            expect(code).to.not.include('node:module')
            expect(code).to.not.include('NODEFS')
        }
    })

    it('every glue is a chunk of its own, so a load only downloads the one it uses', async () => {
        // Emscripten's abort message survives minification, which is how a glue is told apart.
        const glueCode = /Aborted\(/
        const glues = ['glue-memory.js', 'glue-memory-node.js', 'glue-host.js', 'glue-none.js']
        const index = await readFile(join(DIST_DIR, 'index.js'), 'utf8')

        expect(index).to.not.match(glueCode)
        for (const glue of glues) {
            expect(index).to.include(`./${glue}`)
            expect(await readFile(join(DIST_DIR, glue), 'utf8')).to.match(glueCode)
        }
    })

    it('minifying the bundle renames the unwind classes', async () => {
        // The premise of the tests below: a check by class name has nothing left to match on.
        const code = await readFile(join(tempDir, 'index.js'), 'utf8')
        expect(code).to.not.match(/class Emscripten/)
    })

    it('a yield across a C-call boundary still surfaces as an error when minified', async () => {
        const state = await getMinifiedState()
        const emitter = new EventEmitter()
        state.set('yield', () => new Promise((resolve) => emitter.once('resolve', resolve)))
        const resPromise = state.doString(`
            local res = yield():next(function ()
                ("x"):gsub(".", function() coroutine.yield() end)
                return 15
            end)
            print("res", res:await())
        `)

        emitter.emit('resolve')
        await expect(resPromise).to.eventually.be.rejectedWith('attempt to yield across a C-call boundary')

        expect(await state.doString('return 42')).to.equal(42)
    })

    it('a thread timeout inside a JS callback still surfaces as an error when minified', async () => {
        const state = await getMinifiedState({ limits: { timeout: 10 } })
        state.set('promise', Promise.resolve())
        const thread = state.newThread()
        thread.loadString(`
            promise:next(function ()
                while true do
                  -- nothing
                end
            end):await()
        `)
        await expect(thread.run(0, { timeout: 5 })).to.eventually.be.rejectedWith('thread timeout exceeded')

        expect(await state.doString('return 42')).to.equal(42)
    })
})
