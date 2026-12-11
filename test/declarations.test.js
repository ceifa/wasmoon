import { execFile } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'chai'
import { useTempDirs } from './utils.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')

/**
 * The declarations are what a consumer compiles against, under a resolution of their choosing and
 * not ours. One that cannot follow them reports nothing when it skips checking libraries, which
 * most projects do: every type the package exports is `any`, and a mistake in using it compiles.
 * So this compiles a consumer the way each resolution would, with the mistakes that have to be
 * caught marked as expected.
 */
describe('Type declarations', () => {
    const createTempDir = useTempDirs('declarations')

    const CONSUMER = `
        import { LuaRuntime, type CreateStateOptions, type LuaState } from 'wasmoon'
        import { state as pageState } from 'wasmoon/web'

        const options: CreateStateOptions = { inject: true }
        // @ts-expect-error an option that does not exist
        const unknownOption: CreateStateOptions = { thisOptionDoesNotExist: 123 }
        const runtime = await LuaRuntime.load()
        const state: LuaState = runtime.createState(options)
        // @ts-expect-error a promise is not a number
        const notANumber: number = state.doString('return 1')

        export { unknownOption, notANumber, pageState }
    `

    const compile = (moduleResolution, module) => {
        const project = createTempDir()
        writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'consumer', type: 'module' }))
        writeFileSync(join(project, 'index.ts'), CONSUMER)
        // The package as it is installed: by name, through the `exports` of its package.json.
        mkdirSync(join(project, 'node_modules'))
        symlinkSync(ROOT, join(project, 'node_modules', 'wasmoon'), 'junction')

        const args = [
            TSC,
            '--noEmit',
            '--strict',
            '--target',
            'es2024',
            '--lib',
            'es2024,dom',
            '--module',
            module,
            '--moduleResolution',
            moduleResolution,
            // Ours rather than none, so that the declarations are checked and not just resolved.
            '--types',
            'node',
            '--typeRoots',
            join(ROOT, 'node_modules', '@types'),
            'index.ts',
        ]
        return new Promise((resolve) => {
            execFile(process.execPath, args, { cwd: project }, (error, stdout, stderr) =>
                resolve({ code: error?.code ?? 0, output: stdout + stderr }),
            )
        })
    }

    for (const [moduleResolution, module] of [
        ['nodenext', 'nodenext'],
        ['node16', 'node16'],
        ['bundler', 'esnext'],
    ]) {
        it(`resolve under moduleResolution ${moduleResolution}`, async function () {
            this.timeout(60_000)
            const { code, output } = await compile(moduleResolution, module)

            expect(output).to.be.equal('')
            expect(code).to.be.equal(0)
        })
    }
})
