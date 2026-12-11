declare module '*.wasm' {
    const value: string
    export default value
}

// Typed by hand to keep the init options checked against what the build accepts (see
// INCOMING_MODULE_JS_API in utils/build-wasm.sh).
declare module '*/glue.js' {
    const initWasmModule: (
        moduleArg?: Partial<Pick<EmscriptenModule, 'printErr'>> & {
            instantiateWasm: (imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance) => void) => void
            preRun?: (module: import('./module.js').LuaEmscriptenModule) => void
            // Read by the glue without a filesystem only; see utils/no-filesystem.js.
            stdin?: (() => number | null) | null
            stdout?: ((charCode: number | null) => void) | null
            stderr?: ((charCode: number | null) => void) | null
        },
    ) => Promise<import('./module.js').LuaEmscriptenModule>
    export default initWasmModule
}

declare module 'package-version' {
    const value: string
    export default value
}

declare module 'wasm-integrity' {
    const value: string
    export default value
}

declare namespace WebAssembly {
    function promising<T extends (...args: any[]) => any>(fn: T): (...args: Parameters<T>) => Promise<ReturnType<T>>
    const Suspending: new (fn: (...args: any[]) => any) => (...args: any[]) => any
}
