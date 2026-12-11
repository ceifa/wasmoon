// The public .d.ts uses @types/emscripten's ambient globals, which only resolve for consumers
// whose tsconfig `types` lists "emscripten" (e.g. not under `"types": ["node"]`). Added here because
// tsc drops a reference directive written in the source during declaration emit.
import { readFile, writeFile } from 'node:fs/promises'

const ENTRY = 'dist/index.d.ts'
const DIRECTIVE = '/// <reference types="emscripten" />'

const contents = await readFile(ENTRY, 'utf8')
if (!contents.startsWith(DIRECTIVE)) {
    await writeFile(ENTRY, `${DIRECTIVE}\n${contents}`)
}
