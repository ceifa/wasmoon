// The types below are `@types/emscripten` ambient globals. tsc drops a `/// <reference types>` written
// here, so utils/reference-types.js adds it to the emitted declarations for consumers without it.
import LuaBindings from './bindings.gen.js'
import { canSuspend, limitError, type PendingSuspend, settleOrInterrupt, type SettleOutcome, yieldToEventLoop } from './async.js'
import type LuaState from './state.js'
import type Thread from './thread.js'
import { defaultWarnHandler, LUA_REGISTRYINDEX, type LuaAddress, LuaReturn, LuaType, type LuaWarnHandler, PointerSize } from './types.js'
// Virtual modules: rolldown plugins resolve them to package.json's version and build/glue.wasm's hash.
import version from 'package-version'
import wasmIntegrity from 'wasm-integrity'

export type EnvironmentVariables = Record<string, string | undefined>

/**
 * Which filesystem the Lua states see.
 *
 * - `'memory'`: Emscripten's in-memory filesystem (`/tmp`, `/home`, `/dev`), the same everywhere.
 *   Reaches nothing on the host except directories given through {@link LuaModuleOptions.mounts}.
 * - `'host'`: the real filesystem through `node:fs`, with the host's paths, working directory and
 *   permissions. Node only, and no sandbox: Lua can read and write anything the process can.
 * - `'none'`: no filesystem, for a smaller download. File operations, `require` of anything but a
 *   preloaded module and the runtime's file methods fail. Stdio still works through the options.
 */
export type LuaFileSystem = 'memory' | 'host' | 'none'

/** Emscripten's path helpers, for the virtual filesystem rather than the host one. */
export interface EmscriptenPath {
    isAbs: (path: string) => boolean
    normalize: (path: string) => string
    dirname: (path: string) => string
    basename: (path: string) => string
    join: (...paths: string[]) => string
    join2: (left: string, right: string) => string
}

/** The instantiated wasm module, as {@link LuaModule.emscripten}. */
export interface LuaEmscriptenModule extends EmscriptenModule {
    addFunction: typeof addFunction
    removeFunction: typeof removeFunction
    setValue: typeof setValue
    getValue: typeof getValue
    // FS and PATH are missing from `fs: 'none'`; NODEFS is only on the Node `fs: 'memory'` glue.
    FS: typeof FS
    // Exported explicitly: Emscripten 7 no longer puts the backends on FS.filesystems.
    NODEFS: Emscripten.FileSystemType
    PATH: EmscriptenPath
    stringToNewUTF8: typeof stringToNewUTF8
    lengthBytesUTF8: typeof lengthBytesUTF8
    stringToUTF8: typeof stringToUTF8
    UTF8ToString: (ptr: number, maxBytesToRead?: number, ignoreNul?: boolean) => string
    // Unwound by stackRestore rather than freed, so it stays correct when a Lua error longjmps out.
    stringToUTF8OnStack: (str: string) => number
    stackSave: () => number
    stackRestore: (pointer: number) => void
    ENV: EnvironmentVariables
    _wasmoon_isarray: (L: LuaAddress, index: number) => number
    _realloc: (pointer: number, size: number) => number
    _fflush: (stream: number) => number
}

/**
 * The filesystem every state on a runtime shares. In memory unless loaded with `fs: 'host'`, where
 * the same API acts on the real one.
 */
export type EmscriptenFS = LuaEmscriptenModule['FS']

export interface LuaModuleOptions {
    /**
     * Where to load `glue.wasm` from. Defaults to next to this module, falling back to jsDelivr in a
     * browser when that cannot be fetched (e.g. a page opened from `file:`).
     */
    wasmFile?: string | undefined
    /** Environment variables for the Lua states. */
    env?: EnvironmentVariables | undefined
    /** Which filesystem the Lua states see. Defaults to `'memory'`. */
    fs?: LuaFileSystem | undefined
    /**
     * Host directories to expose in the in-memory filesystem, keyed by the absolute path Lua sees.
     * `{ '/scripts': './lua' }` exposes `./lua/init.lua` read-write as `/scripts/init.lua` and nothing
     * else of the host. Node only, with `fs: 'memory'`. Mount points cannot nest, and each host path
     * must be an existing directory.
     */
    mounts?: Readonly<Record<string, string>> | undefined
    /** Called once per read. An empty string (or nothing) means EOF. */
    stdin?: (() => string | null | undefined) | undefined
    /** Called with each line, without the line break, or with a partial line when Lua flushes or suspends. */
    stdout?: ((content: string) => void) | undefined
    stderr?: ((content: string) => void) | undefined
    /** Where diagnostics go, while loading and from every state that does not override it. Defaults to `console.warn`. */
    onWarn?: LuaWarnHandler | undefined
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

// Larger strings get their own allocation, so one huge string cannot pin a huge scratch buffer.
const INITIAL_STRING_BUFFER_SIZE = 256
const REUSABLE_STRING_BUFFER_LIMIT = 64 * 1024
// Worst case UTF-8 expansion for a JS (UTF-16) string.
const MAX_UTF8_BYTES_PER_CHAR = 3
// LUA_RIDX_MAINTHREAD from lua.h.
const LUA_RIDX_MAINTHREAD = 3

// C string arguments are nearly always fixed names (metatables, globals, keys), so their encoding is
// cached. Bounded because callers can also pass arbitrary strings; past the bounds they go on the stack.
const C_STRING_CACHE_LIMIT = 512
const C_STRING_CACHE_MAX_LENGTH = 128

/** `None` must stay 0: callers test the mode as falsy. */
const enum StringArgument {
    None = 0,
    Cached = 1,
    /** Re-encoded every time, so one-off strings cannot fill the cache. */
    Uncached = 2,
}

// Longer strings go on the heap: the wasm stack is 1MB, shared with the Lua calls made through the
// binding, and a whole chunk of source would overflow it.
const STACK_STRING_LIMIT = 1024

// Above this, TextEncoder with the cached buffer view beats copying byte by byte in JS (measured).
const INLINE_ENCODE_LIMIT = 24
// Above this, TextDecoder beats gathering the bytes in JS (measured).
const INLINE_DECODE_LIMIT = 32
// Short reads are mostly the same few names, so their decoded strings are reused, which also keeps
// the property lookups they feed on one internalized string. Direct mapped; must be a power of two.
const DECODED_STRING_CACHE_SIZE = 32

// Emscripten signature letters to wasm value types. `p` is i32, as the build has no MEMORY64.
const WASM_SIGNATURE_TYPES: Record<string, number> = { i: 0x7f, p: 0x7f, j: 0x7e, f: 0x7d, d: 0x7c, e: 0x6f }
const trampolineModules = new Map<string, WebAssembly.Module>()

function wasmType(signature: string, letter: string): number {
    const type = WASM_SIGNATURE_TYPES[letter]
    if (type === undefined) {
        throw new Error(`unsupported wasm signature '${signature}': no type for '${letter}'`)
    }
    return type
}

/**
 * A wasm module re-exporting its one imported function, which gives a JS callback the wasm identity
 * the indirect function table requires. See {@link LuaModule.addFunction}.
 */
function buildTrampolineModule(signature: string): WebAssembly.Module {
    const parameters = [...signature.slice(1)].map((letter) => wasmType(signature, letter))
    const results = signature[0] === 'v' ? [] : [wasmType(signature, signature[0])]
    // Every count below is written as one byte, which is valid LEB128 only under 128.
    if (parameters.length > 0x7f) {
        throw new Error(`unsupported wasm signature '${signature}': ${parameters.length} parameters`)
    }

    // func type: params -> results
    const functionType = [0x60, parameters.length, ...parameters, results.length, ...results]
    const typeSection = [0x01, functionType.length + 1, 0x01, ...functionType]
    // import "e"."f" as function 0, then export it as "f"
    const importSection = [0x02, 0x07, 0x01, 0x01, 0x65, 0x01, 0x66, 0x00, 0x00]
    const exportSection = [0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x00]

    return new WebAssembly.Module(Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...typeSection, ...importSection, ...exportSection]))
}

interface ResolvedMount {
    /** Absolute, with no trailing slash and no `.` or `..` in it. */
    virtualPath: string
    /** Absolute host path of a directory that exists. */
    hostPath: string
}

const MOUNTS_NEED_MEMORY_FS = `mounts belong to fs: 'memory'; with 'host' every host path is already reachable, and 'none' has nothing to mount into`

/**
 * Synchronous, so a mount can be added after loading without the load paying for a `node:fs`
 * import it usually does not need. Null outside Node.
 */
function nodeBuiltin<T>(name: string): T | null {
    return (globalThis.process?.getBuiltinModule?.(name) as T | undefined) ?? null
}

// Shared per URL so another runtime skips the download and compile. Failures are evicted so a
// later load can retry.
const compiledWasm = new Map<string, Promise<WebAssembly.Module>>()

function compileWasm(url: string, isNode: boolean, integrity = ''): Promise<WebAssembly.Module> {
    let compiled = compiledWasm.get(url)
    if (!compiled) {
        compiled = fetchAndCompileWasm(url, isNode, integrity)
        compiledWasm.set(url, compiled)
        compiled.catch(() => compiledWasm.delete(url))
    }
    return compiled
}

async function fetchAndCompileWasm(url: string, isNode: boolean, integrity: string): Promise<WebAssembly.Module> {
    // Node's fetch takes no file: URL, and a wasmFile there may be a plain path too.
    if (isNode && !/^(https?|data|blob):/.test(url)) {
        // Sync on purpose: on a cold start loading node:fs/promises alone costs more than the read.
        const { readFileSync } = nodeBuiltin<typeof import('node:fs')>('node:fs')!
        return await WebAssembly.compile(readFileSync(url.startsWith('file:') ? new URL(url) : url))
    }

    const response = await fetch(url, { integrity })
    if (!response.ok) {
        throw new Error(`fetching ${url} failed with status ${response.status}`)
    }
    // compileStreaming refuses a response not served as application/wasm.
    if (response.headers.get('content-type')?.split(';')[0]?.trim() === 'application/wasm') {
        return await WebAssembly.compileStreaming(response)
    }
    return await WebAssembly.compile(await response.arrayBuffer())
}

async function compileDefaultWasm(isNode: boolean, warn: LuaWarnHandler): Promise<WebAssembly.Module> {
    try {
        // Written in the shape bundlers look for, so they emit or inline the asset.
        return await compileWasm(new URL('glue.wasm', import.meta.url).href, isNode)
    } catch (err) {
        // In a browser a file: page cannot fetch a sibling, and a bundler may not emit the asset.
        // In Node it is just a broken install.
        if (isNode) {
            throw err
        }

        // Pinned to this version and build hash, so it only covers published releases.
        const remoteWasmFile = `https://cdn.jsdelivr.net/npm/wasmoon@${version}/dist/glue.wasm`
        warn(`could not load glue.wasm from next to the bundle, falling back to ${remoteWasmFile}`, err)
        try {
            return await compileWasm(remoteWasmFile, isNode, wasmIntegrity)
        } catch (remoteErr) {
            throw new Error(
                `failed to load the Lua wasm module, both from next to the bundle and from ${remoteWasmFile}. ` +
                    `The fallback only covers published builds of wasmoon, whose CDN copy matches this one byte for byte, ` +
                    `so pass wasmFile to point at your own copy.`,
                { cause: remoteErr },
            )
        }
    }
}

/** Validates eagerly, so a bad mount is an error now rather than a directory that turns up empty. */
function resolveMount(virtualPath: string, hostPath: string): ResolvedMount {
    const where = `cannot mount '${hostPath}' at '${virtualPath}'`

    const fs = nodeBuiltin<typeof import('node:fs')>('node:fs')
    const path = nodeBuiltin<typeof import('node:path')>('node:path')
    if (!fs || !path) {
        throw new Error(`${where}: reaching a host directory needs node:fs, which only Node has`)
    }

    // Deliberately not normalized: a path that means something else is refused, not quietly changed.
    const mountPoint = virtualPath.replace(/\/+$/, '')
    if (!/^(\/[^/]+)+$/.test(mountPoint)) {
        throw new Error(`${where}: the mount point has to be an absolute path below the root, such as '/scripts'`)
    }
    if (mountPoint.split('/').some((segment) => segment === '.' || segment === '..')) {
        throw new Error(`${where}: the mount point has to be a normalized path, with no '.' or '..' segments`)
    }

    if (hostPath.startsWith('~')) {
        // Only shells expand it; path.resolve would make it a directory named '~' under the cwd.
        throw new Error(`${where}: '~' is not expanded, so pass an absolute path (os.homedir() and a join)`)
    }
    const root = path.resolve(hostPath)

    let isDirectory: boolean
    try {
        isDirectory = fs.statSync(root).isDirectory()
    } catch (err) {
        throw new Error(`${where}: '${root}' could not be read`, { cause: err })
    }
    if (!isDirectory) {
        // NODEFS mounts lazily and would only fail on the first lookup inside it.
        throw new Error(`${where}: '${root}' is not a directory`)
    }

    return { virtualPath: mountPoint, hostPath: root }
}

/** Mounts must be disjoint: a nested one would have its mount point created in the outer host directory. */
function assertMountFits(live: readonly ResolvedMount[], candidate: ResolvedMount): void {
    // The trailing slashes keep '/scripts2' out of '/scripts'; an equal pair matches both ways.
    const overlapping = live.find(
        (mount) =>
            `${candidate.virtualPath}/`.startsWith(`${mount.virtualPath}/`) ||
            `${mount.virtualPath}/`.startsWith(`${candidate.virtualPath}/`),
    )
    if (overlapping) {
        throw new Error(`cannot mount at '${candidate.virtualPath}': it overlaps the mount point '${overlapping.virtualPath}'`)
    }
}

function mountHostDirectory(emscripten: LuaEmscriptenModule, { virtualPath, hostPath }: ResolvedMount): void {
    if (!emscripten.NODEFS) {
        throw new Error(`mounts need glue-memory-node.js, which the bundle replaced with a stub because it targets the browser`)
    }
    emscripten.FS.mkdirTree(virtualPath)
    emscripten.FS.mount(emscripten.NODEFS, { root: hostPath }, virtualPath)
}

/** Emscripten uses WASI's errno numbering, not the host's. */
const EAGAIN = 6
/**
 * `lua_Debug` on wasm32: nine word sized fields, then `nups` and `nparams` a byte each. 116 bytes,
 * rounded up.
 */
const LUA_DEBUG_SIZE = 128
const LUA_DEBUG_NPARAMS = 37
/** In milliseconds. */
const MAX_RETRY_DELAY = 10

/**
 * Node makes stdio pipes non-blocking, which C stdio does not expect: a write to a full pipe fails
 * with EAGAIN (`print` ignores it, silently truncating output) and a read from an empty one fails
 * instead of waiting. So retry until it goes through; Node cannot wait on a descriptor
 * synchronously, so sleep with a backoff that starts at zero.
 */
function waitOnNonBlockingDescriptors(filesystem: EmscriptenFS): void {
    const sleeper = new Int32Array(new SharedArrayBuffer(4))
    const waiting = <T extends (...args: any[]) => number>(operation: T): T =>
        ((...args: any[]): number => {
            for (let attempt = 0; ; attempt++) {
                try {
                    return operation.apply(filesystem, args)
                } catch (error) {
                    if ((error as { errno?: number } | null)?.errno !== EAGAIN) {
                        throw error
                    }
                    Atomics.wait(sleeper, 0, 0, Math.min(attempt, MAX_RETRY_DELAY))
                }
            }
        }) as T

    filesystem.read = waiting(filesystem.read)
    filesystem.write = waiting(filesystem.write)
}

// Weak, so a runtime nobody keeps can still be collected.
let flushedAtExit: Set<WeakRef<LuaEmscriptenModule>> | undefined

/**
 * Flushes C stdio at process exit, as a C program would: otherwise a file a script left open loses
 * its last writes.
 */
function flushAtExit(emscripten: LuaEmscriptenModule): void {
    if (flushedAtExit === undefined) {
        const modules = (flushedAtExit = new Set())
        process.on('exit', () => {
            for (const reference of modules) {
                try {
                    reference.deref()?._fflush(0)
                } catch {
                    // Nothing to report to; the other modules still need flushing.
                }
            }
        })
    }
    for (const reference of flushedAtExit) {
        if (reference.deref() === undefined) {
            flushedAtExit.delete(reference)
        }
    }
    flushedAtExit.add(new WeakRef(emscripten))
}

interface PendingResume {
    suspend: PendingSuspend
    stackPointer: number
    savedStack: Uint8Array | undefined
    outcome: SettleOutcome
}

interface PreRunConfig {
    env: EnvironmentVariables | undefined
    mounts: readonly ResolvedMount[]
    stdin?: LuaModuleOptions['stdin']
    stdout?: LuaModuleOptions['stdout']
    stderr?: LuaModuleOptions['stderr']
}

/**
 * Not a closure over `initialize`: Emscripten keeps `Module.preRun` for the module's lifetime, and a
 * closure would pin that whole scope.
 */
function createPreRun(config: PreRunConfig): (initializedModule: LuaEmscriptenModule) => void {
    return (initializedModule: LuaEmscriptenModule): void => {
        if (typeof config.env === 'object') {
            Object.assign(initializedModule.ENV, config.env)
        }

        // `fs: 'host'` needs nothing here: that glue is NODERAWFS, already the host's filesystem.
        for (const mount of config.mounts) {
            mountHostDirectory(initializedModule, mount)
        }

        if (config.stdin || config.stdout || config.stderr) {
            initializedModule.FS.init(createInputReader(config.stdin), createOutputWriter(config.stdout), createOutputWriter(config.stderr))
        }
    }
}

export default class LuaModule extends LuaBindings {
    public static async initialize(opts: Readonly<LuaModuleOptions> = {}): Promise<LuaModule> {
        const warn = opts.onWarn ?? defaultWarnHandler
        // Not a `window` check: jsdom and Electron renderers are Node with a DOM bolted on.
        const isNode = typeof globalThis.process?.versions?.node === 'string'

        const fs = opts.fs ?? 'memory'
        const mountEntries = Object.entries(opts.mounts ?? {})

        if (fs === 'host' && !isNode) {
            throw new Error(`fs: 'host' is the real filesystem, which only Node has; elsewhere use the default 'memory' one`)
        }
        if (fs !== 'memory' && mountEntries.length > 0) {
            throw new Error(MOUNTS_NEED_MEMORY_FS)
        }

        // Resolved before instantiating, so a bad mount fails the load rather than leaving a module behind.
        const mounts: ResolvedMount[] = []
        for (const [virtualPath, hostPath] of mountEntries) {
            const mount = resolveMount(virtualPath, hostPath)
            assertMountFits(mounts, mount)
            mounts.push(mount)
        }

        // Fetched here rather than by the glue, so the wasm download and compile overlap the glue chunk's.
        const wasm = opts.wasmFile === undefined ? compileDefaultWasm(isNode, warn) : compileWasm(opts.wasmFile, isNode)

        // Four glues over one wasm (see utils/build-wasm.sh), each its own chunk so only the one used
        // is downloaded. Browser bundles stub out the Node-only ones.
        const glue =
            fs === 'host'
                ? import('../build/host/glue.js')
                : fs === 'none'
                  ? import('../build/none/glue.js')
                  : isNode
                    ? import('../build/memory-node/glue.js')
                    : import('../build/glue.js')

        let [{ default: init }, wasmModule] = await Promise.all([glue, wasm])
        if (typeof init !== 'function') {
            // The `browser` field stubs the Node-only glues. A browser bundle under a Node lookalike
            // (jsdom, Electron renderer) can still use the web memory glue if it needs no mounts.
            if (fs === 'memory' && mounts.length === 0) {
                ;({ default: init } = await import('../build/glue.js'))
            } else {
                const glueName = fs === 'host' ? 'glue-host.js' : 'glue-memory-node.js'
                const feature = fs === 'host' ? `fs: 'host'` : 'mounts'
                throw new Error(`${feature} needs ${glueName}, which the bundle replaced with a stub because it targets the browser`)
            }
        }

        // Without a filesystem there is no FS.init, so that glue takes stdio directly, with the same
        // defaults the other glues use.
        const stdio =
            fs === 'none'
                ? {
                      stdin: createInputReader(opts.stdin),
                      stdout: createOutputWriter(opts.stdout ?? ((line) => console.log(line))),
                      stderr: createOutputWriter(opts.stderr ?? warn),
                  }
                : {}
        const preRun = createPreRun({
            env: opts.env,
            mounts,
            ...(fs === 'none' ? {} : { stdin: opts.stdin, stdout: opts.stdout, stderr: opts.stderr }),
        })

        // Emscripten gives instantiateWasm no way to fail, so a failure rejects the load through this.
        let instantiationFailed!: (error: unknown) => void
        const failure = new Promise<never>((_, reject) => {
            instantiationFailed = reject
        })
        const instantiateWasm = (imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance) => void): void => {
            void (async () => {
                try {
                    receive(await WebAssembly.instantiate(wasmModule, imports))
                } catch (error) {
                    instantiationFailed(error)
                }
            })()
        }

        const emscripten = await Promise.race([init({ instantiateWasm, preRun, printErr: (line) => warn(line), ...stdio }), failure])
        if (fs === 'host') {
            waitOnNonBlockingDescriptors(emscripten.FS)
        }
        // Only where a file is a real one: with `fs: 'host'`, and inside a mount.
        if (isNode && fs !== 'none') {
            flushAtExit(emscripten)
        }
        return new LuaModule(emscripten, opts.onWarn, fs, mounts)
    }

    /** The handler passed to {@link LuaModule.initialize}, which states created on it inherit. */
    public readonly onWarn: LuaWarnHandler | undefined
    /** Which filesystem this module was loaded with, as {@link LuaModuleOptions.fs}. */
    public readonly fs: LuaFileSystem

    declare public wasmoon_set_await_hook: (hook: number, resumeHook: number) => void
    /**
     * `lua_getglobal` that catches errors from an `__index` on the globals, for callers with no Lua
     * call below them. Returns the pushed type or, negated, the status of the error pushed instead.
     */
    declare public wasmoon_getglobal: (L: LuaAddress, name: string) => number
    /** `lua_setglobal` likewise, returning the status. An error takes the place of the value. */
    declare public wasmoon_setglobal: (L: LuaAddress, name: string) => LuaReturn
    declare public wasmoon_push_jsfunction: (L: LuaAddress, callHook: number) => void
    declare public wasmoon_push_cached: (L: LuaAddress, cacheRef: number, index: number, expectedType: LuaType) => number
    declare public wasmoon_metatable_ptr: (L: LuaAddress, idx: number) => LuaAddress

    /** Keyed by main thread address. */
    public readonly states = new Map<LuaAddress, LuaState>()
    /** The C function shared by every closure `wasmoon_push_jsfunction` creates. */
    public jsFunctionCFunction = 0
    /**
     * Set by the message handler of the running synchronous pcall: the traceback, gone once the call
     * unwinds, and whether JS raised the error. `Thread.pcall` saves them around nested calls.
     */
    public pcallTraceback: string | undefined
    public pcallRaisedByJs = false
    private readonly mounts: ResolvedMount[]

    private readonly cStringCache = new Map<string, number>()
    private readonly sharedFunctions = new Map<string, number>()
    // Parallel arrays, so no record is allocated per reference. Live slots hold a positive count;
    // free slots hold the negated next free index (<= 0). Indices are one-based so a reference box
    // never holds a null pointer.
    private readonly refValues: unknown[] = []
    private readonly refCounts: number[] = []
    private firstFreeReference = 0
    private highestReference = 0
    private readonly referenceIndexes = new WeakMap<WeakKey, number>()
    private lastRefIndex?: number

    // Lua strings may contain NUL, so these bypass Emscripten's NUL-terminated string marshalling.
    private readonly rawLuaToLString: (L: LuaAddress, idx: number, len: number) => number
    private readonly rawLuaLToLString: (L: LuaAddress, idx: number, len: number) => number
    private readonly rawLuaPushString: (L: LuaAddress, s: number) => number

    // C writes these right before returning and they are read right after with no await in between,
    // so one shared slot each is reentrancy safe.
    private readonly sizeScratch: number
    private readonly gcArgsScratch: number
    private readonly rawLuaGc: (L: LuaAddress, what: number, args: number) => number
    /** The `nresults` out parameter for {@link lua_resume}. */
    public readonly resultCountScratch: number
    private readonly debugScratch: number
    /**
     * The light userdata the debug hook unwinds an interrupted run with. Nothing else pushes this
     * address, so finding it proves the error came from a limit (see `Thread.assertOk`). Light, so
     * the hook allocates nothing: under a tight `memory.max` a real userdata would fail and report a
     * memory error instead of the limit.
     */
    public readonly interruptToken: number
    /**
     * The wasm stack pointer with none of our frames below. A suspension frees the C stack from the
     * run's frontier up to here and restores it before resuming. See {@link ensureAwaitHook}.
     */
    public readonly mainStackPointer: number
    /** Without JSPI an `:await()` is an error and everything else works. */
    public readonly jspiSupported: boolean
    /** `lua_resume` wrapped in `WebAssembly.promising`, or the plain export without JSPI. */
    public readonly suspendableResume: (...args: Parameters<LuaModule['lua_resume']>) => Promise<LuaReturn> | LuaReturn
    /**
     * True only while nothing but wasm frames lie between a promising resume and the running code,
     * so a suspend would reach the promising boundary. Anything that puts a JS frame in between (a
     * sync entry point, a JS function Lua called) clears it while that frame is live, so an await
     * under it raises an error instead of trapping.
     */
    public stackCanSuspend = false
    /** Read synchronously by the await hook right after the await closure returns, so one slot is reentrancy safe. */
    public pendingSuspend: PendingSuspend | undefined
    /** What `Thread.callProtected` runs under its pcall, read by the C function it pushed. */
    public protectedBody: (() => void) | undefined
    /** The innermost Lua driver. Installed only while entering or continuing Lua. */
    public activeRun: Thread | undefined
    /**
     * The coroutine whose call into JS is on the stack, or 0. A call back into Lua nests in it, which
     * need not be the run's own thread: a coroutine the script made is deeper in C calls.
     */
    public callingL: LuaAddress = 0
    private asyncSteps = 0

    /** Fairness amortized across all runs; the common step allocates nothing. */
    public scheduleAsync(): Promise<void> | undefined {
        if (++this.asyncSteps < 256) {
            return undefined
        }
        this.asyncSteps = 0
        return yieldToEventLoop()
    }
    private stringBuffer = 0
    private stringBufferCapacity = 0
    private stringBufferView: Uint8Array | undefined
    private stringBufferLent = false
    private awaitHookInstalled = false
    // Allocated lazily on the first short ASCII read. Empty slots hold '' under hash 0, which no
    // non-empty read can match.
    private decodedStrings: string[] | undefined
    private decodedStringHashes!: Int32Array
    // The hash last missed in each slot, so a string is cached only once it has been read twice.
    private candidateStringHashes!: Int32Array

    public constructor(
        module: LuaEmscriptenModule,
        onWarn?: LuaWarnHandler,
        fs: LuaFileSystem = 'memory',
        mounts: readonly ResolvedMount[] = [],
    ) {
        // The bindings are generated from the Lua headers by utils/create-bindings.js.
        super(module)
        this.onWarn = onWarn
        this.fs = fs
        this.mounts = [...mounts]

        this.rawLuaGc = this.exported('lua_gc')
        this.rawLuaToLString = this.exported('lua_tolstring')
        this.rawLuaLToLString = this.exported('luaL_tolstring')
        this.rawLuaPushString = this.exported('lua_pushstring')
        this.wasmoon_set_await_hook = this.exported('wasmoon_set_await_hook')
        this.wasmoon_getglobal = this.wrapWithStringArguments(this.exported('wasmoon_getglobal'), 'nns')
        this.wasmoon_setglobal = this.wrapWithStringArguments(this.exported('wasmoon_setglobal'), 'nns')
        this.wasmoon_push_jsfunction = this.exported('wasmoon_push_jsfunction')
        this.wasmoon_push_cached = this.exported('wasmoon_push_cached')
        this.wasmoon_metatable_ptr = this.exported('wasmoon_metatable_ptr')

        // One block for every out parameter, plus a unique address for the interrupt token.
        const scratch = module._malloc(5 * PointerSize + LUA_DEBUG_SIZE)
        if (!scratch) {
            throw new Error('failed to allocate the scratch buffers for C out parameters')
        }
        this.sizeScratch = scratch
        this.resultCountScratch = scratch + PointerSize
        this.gcArgsScratch = scratch + 2 * PointerSize
        this.interruptToken = scratch + 4 * PointerSize
        this.debugScratch = scratch + 5 * PointerSize

        this.mainStackPointer = this.stackSave()
        this.jspiSupported = canSuspend()
        this.suspendableResume = this.jspiSupported ? WebAssembly.promising(this.lua_resume) : this.lua_resume
    }

    /** Installs the JSPI suspend/resume hooks on first `:await()`, so sync runtimes skip them. */
    public ensureAwaitHook(): void {
        if (this.awaitHookInstalled) {
            return
        }
        this.awaitHookInstalled = true
        const resumes = new Map<number, PendingResume>()
        let nextReference = 0
        const awaitHook = this.emscripten.addFunction(
            new WebAssembly.Suspending(async (): Promise<number> => {
                const suspend = this.pendingSuspend
                this.pendingSuspend = undefined
                if (suspend === undefined) {
                    throw new Error('the await hook ran with no pending suspend')
                }

                const stackPointer = this.stackSave()
                const savedStack = stackPointer < this.mainStackPointer ? this.heap.slice(stackPointer, this.mainStackPointer) : undefined
                this.stackRestore(this.mainStackPointer)

                this.activeRun = undefined
                this.stackCanSuspend = false
                const pause = this.scheduleAsync()
                // Observe rejection before taking the fairness pause.
                let outcome: SettleOutcome
                if (suspend.signal === undefined && suspend.deadline === undefined) {
                    try {
                        outcome = { status: 'fulfilled', value: await suspend.promise }
                    } catch (error) {
                        outcome = { status: 'rejected', error }
                    }
                } else {
                    outcome = await settleOrInterrupt(suspend.promise, suspend.signal, suspend.deadline)
                }
                if (pause) {
                    await pause
                }

                const reference = (nextReference = (nextReference + 1) | 0)
                resumes.set(reference, { suspend, stackPointer, savedStack, outcome })
                return reference
            }),
            'ii',
        )
        const resumeHook = this.addFunction((reference: number): number => {
            const entry = resumes.get(reference)!
            resumes.delete(reference)
            const { suspend, savedStack, stackPointer, outcome } = entry
            if (suspend.run.isClosed()) {
                throw new Error('the Lua state is closed')
            }
            if (savedStack) {
                this.heap.set(savedStack, stackPointer)
            }
            this.stackRestore(stackPointer)
            this.stackCanSuspend = true
            this.activeRun = suspend.run

            // A fairness pause can outlast the deadline even after settlement.
            const interrupt = outcome.status === 'interrupted' ? undefined : limitError(suspend.signal, suspend.deadline)
            if (interrupt) {
                return suspend.thread.interruptWith(interrupt)
            }
            if (outcome.status === 'interrupted') {
                return suspend.thread.interruptWith(outcome.error)
            }
            if (outcome.status === 'fulfilled') {
                return suspend.thread.pushReturnValues(outcome.value)
            }
            return suspend.thread.raise(outcome.error || new Error('promise rejected with no error'))
        }, 'ii')
        this.wasmoon_set_await_hook(awaitHook, resumeHook)
    }

    /** Resolves any `lua_State*` to its Thread wrapper, without wasm calls on the common paths. */
    public threadFor(L: LuaAddress): Thread {
        const active = this.activeRun
        if (active?.address === L) {
            return active
        }
        const state = this.states.get(L)
        if (state !== undefined) {
            return state
        }
        if (this.states.size === 1) {
            return (active ?? this.states.values().next().value!).stateToThread(L)
        }
        this.lua_rawgeti(L, LUA_REGISTRYINDEX, LUA_RIDX_MAINTHREAD)
        const main = this.lua_tothread(L, -1)
        this.lua_pop(L, 1)
        return this.states.get(main)!.stateToThread(L)
    }

    /** Registers a callback once per module, shared by every state and thread on it. */
    public sharedFunction(key: string, create: () => (...args: any[]) => any, signature: string): number {
        let pointer = this.sharedFunctions.get(key)
        if (pointer === undefined) {
            pointer = this.addFunction(create(), signature)
            this.sharedFunctions.set(key, pointer)
        }
        return pointer
    }

    /**
     * Exposes a host directory in the in-memory filesystem, like {@link LuaModuleOptions.mounts} does
     * at load time. Node only, with `fs: 'memory'`.
     */
    public mount(virtualPath: string, hostPath: string): void {
        if (this.fs !== 'memory') {
            throw new Error(MOUNTS_NEED_MEMORY_FS)
        }

        const mount = resolveMount(virtualPath, hostPath)
        assertMountFits(this.mounts, mount)
        mountHostDirectory(this.emscripten, mount)
        this.mounts.push(mount)
    }

    /**
     * Writes out what C stdio still buffers for every open file, stdout and stderr. Closing a file or
     * its state also does it, and under Node so does process exit for a runtime still referenced.
     * Throws when a write fails, leaving the file as far as it got.
     */
    public flush(): void {
        if (this.emscripten._fflush(0) !== 0) {
            throw new Error('failed to write out the buffered output of an open file')
        }
    }

    /** The emscripten module's `FS`. Throws with `fs: 'none'`. */
    public get filesystem(): EmscriptenFS {
        this.assertFilesystem()
        return this.emscripten.FS
    }

    /** The emscripten module's `PATH`. Throws with `fs: 'none'`. */
    public get path(): EmscriptenPath {
        this.assertFilesystem()
        return this.emscripten.PATH
    }

    private assertFilesystem(): void {
        if (this.fs === 'none') {
            throw new Error(`there is no filesystem with fs: 'none'; load with 'memory' (the default) or 'host' to have one`)
        }
    }

    /** Detaches a {@link LuaModule.mount}, leaving its mount point behind as an empty directory. */
    public unmount(virtualPath: string): void {
        this.filesystem.unmount(virtualPath)
        // Only after Emscripten accepted the unmount, so the bookkeeping stays accurate. Emscripten
        // also accepts a trailing slash, which resolveMount stripped.
        const mountPoint = virtualPath.replace(/\/+$/, '')
        const index = this.mounts.findIndex((mount) => mount.virtualPath === mountPoint)
        if (index >= 0) {
            this.mounts.splice(index, 1)
        }
    }

    /**
     * Bytes that aren't valid UTF-8 are replaced with U+FFFD. Use {@link lua_tobytes} when the
     * value holds arbitrary binary data (`string.dump`, `string.pack`, ciphertext, ...).
     */
    public lua_tolstring(L: LuaAddress, idx: number, len: number | null = null): string {
        return this.toLString(this.rawLuaToLString, L, idx, len)
    }

    /** Goes through the `__tostring` metamethod, which leaves the result on the stack. */
    public luaL_tolstring(L: LuaAddress, idx: number, len: number | null = null): string {
        return this.toLString(this.rawLuaLToLString, L, idx, len)
    }

    public lua_tobytes(L: LuaAddress, idx: number): Uint8Array | undefined {
        const pointer = this.rawLuaToLString(L, idx, this.sizeScratch)
        if (!pointer) {
            return undefined
        }
        // Copied: a view would be detached by the next heap growth.
        return this.heap.slice(pointer, pointer + this.readPointer(this.sizeScratch))
    }

    /** A number is a pointer to a NUL-terminated C string, and `null` pushes nil, as in C. */
    public lua_pushstring(L: LuaAddress, s: string | number | null): void {
        if (s === null || s === undefined) {
            this.lua_pushnil(L)
        } else if (typeof s === 'number') {
            this.rawLuaPushString(L, s)
        } else if (s.length === 0) {
            this.lua_pushlstring(L, 0, 0)
        } else {
            const capacity = s.length * MAX_UTF8_BYTES_PER_CHAR
            const pointer = this.acquireStringBuffer(capacity)
            try {
                this.lua_pushlstring(L, pointer, this.writeString(s, pointer, capacity))
            } finally {
                this.releaseStringBuffer(pointer)
            }
        }
    }

    public lua_pushbytes(L: LuaAddress, bytes: Uint8Array): void {
        const pointer = this.acquireStringBuffer(bytes.length)
        try {
            this.heap.set(bytes, pointer)
            this.lua_pushlstring(L, pointer, bytes.length)
        } finally {
            this.releaseStringBuffer(pointer)
        }
    }

    /**
     * Short ASCII is built with one `fromCharCode`: below its TextDecoder threshold Emscripten's
     * decoder concatenates per character, which cost more than the decode for the short names that
     * dominate. NUL is an ordinary byte here.
     */
    public readString(pointer: number, length: number): string {
        if (!length) {
            return ''
        }
        const heap = this.heap
        if (length <= INLINE_DECODE_LIMIT) {
            let hash = length
            let index = 0
            while (index < length) {
                const code = heap[pointer + index]
                if (code > 0x7f) {
                    break
                }
                hash = (Math.imul(hash, 31) + code) | 0
                index++
            }
            if (index === length) {
                let strings = this.decodedStrings
                if (!strings) {
                    this.decodedStringHashes = new Int32Array(DECODED_STRING_CACHE_SIZE)
                    this.candidateStringHashes = new Int32Array(DECODED_STRING_CACHE_SIZE)
                    this.decodedStrings = strings = new Array<string>(DECODED_STRING_CACHE_SIZE).fill('')
                }
                const slot = hash & (DECODED_STRING_CACHE_SIZE - 1)
                if (this.decodedStringHashes[slot] === hash) {
                    const cached = strings[slot]
                    if (cached.length === length && isAsciiAt(cached, heap, pointer)) {
                        return cached
                    }
                }
                const text = decodeAscii(heap, pointer, length)
                // Stored only on a repeated hash, so a stream of one-off strings (the values of a
                // copied table) does not evict the names read in between.
                if (this.candidateStringHashes[slot] === hash) {
                    strings[slot] = text
                    this.decodedStringHashes[slot] = hash
                } else {
                    this.candidateStringHashes[slot] = hash
                }
                return text
            }
        }
        return textDecoder.decode(heap.subarray(pointer, pointer + length))
    }

    /**
     * Calls `use` with a NUL terminated copy of `value` in wasm memory, valid only for that call.
     * The shared buffer is marked lent meanwhile: Lua may still be parsing from it when a GC runs a
     * finalizer that pushes a string, which must then allocate instead of overwriting it.
     */
    public withCString<T>(value: string, use: (pointer: number, length: number) => T): T {
        // The NUL is not counted in the length, but callers reading it as a C string need it.
        const capacity = value.length * MAX_UTF8_BYTES_PER_CHAR + 1
        const pointer = this.acquireStringBuffer(capacity)
        const lent = this.stringBufferLent
        this.stringBufferLent = true
        try {
            const written = this.writeString(value, pointer, capacity - 1)
            this.heap[pointer + written] = 0
            return use(pointer, written)
        } finally {
            this.stringBufferLent = lent
            this.releaseStringBuffer(pointer)
        }
    }

    /** Short ASCII is copied directly: TextEncoder's subarray view costs more than the encoding at that size. */
    private writeString(value: string, pointer: number, capacity: number): number {
        const heap = this.heap
        const length = value.length
        if (length <= INLINE_ENCODE_LIMIT) {
            let index = 0
            while (index < length) {
                const code = value.charCodeAt(index)
                if (code > 0x7f) {
                    break
                }
                heap[pointer + index] = code
                index++
            }
            if (index === length) {
                return length
            }
            // Non-ASCII: re-encoded from the start, overwriting the partial copy.
        }

        let view: Uint8Array
        if (pointer === this.stringBuffer) {
            if (this.stringBufferView?.buffer !== heap.buffer) {
                this.stringBufferView = heap.subarray(pointer, pointer + this.stringBufferCapacity)
            }
            view = this.stringBufferView
        } else {
            view = heap.subarray(pointer, pointer + capacity)
        }
        return textEncoder.encodeInto(value, view).written
    }

    /** The 32 bit word at `pointer`; also reads the C API's size and count out parameters, which are the same width. */
    public readPointer(pointer: number): number {
        return this.emscripten.HEAPU32[pointer >>> 2]
    }

    public writePointer(pointer: number, value: number): void {
        this.emscripten.HEAPU32[pointer >>> 2] = value
    }

    public stackSave(): number {
        return this.emscripten.stackSave()
    }

    public stackRestore(pointer: number): void {
        this.emscripten.stackRestore(pointer)
    }

    /**
     * Puts a JS callback in the indirect function table and returns the pointer Lua calls it
     * through. Release it with {@link removeFunction}.
     *
     * Emscripten's addFunction compiles a wrapper module per callback; this compiles one per
     * signature, which matters since every state installs several. Unlike Emscripten's, calls are not
     * deduplicated by callback identity, so registering a callback twice needs releasing twice.
     */
    public addFunction(callback: (...args: any[]) => any, signature: string): number {
        let trampoline = trampolineModules.get(signature)
        if (trampoline === undefined) {
            trampoline = buildTrampolineModule(signature)
            trampolineModules.set(signature, trampoline)
        }

        const wrapped = new WebAssembly.Instance(trampoline, { e: { f: callback } }).exports.f as (...args: any[]) => any
        // Already a wasm function, so Emscripten only does the slot bookkeeping.
        return this.emscripten.addFunction(wrapped, signature)
    }

    /** Frees a table slot taken by {@link addFunction}. */
    public removeFunction(pointer: number): void {
        this.emscripten.removeFunction(pointer)
    }

    /** The `__gc` for reference boxes ({@link pushReferenceBox}), one per module rather than per extension per state. */
    public referenceGcFunction(): number {
        return this.sharedFunction(
            'ref_gc',
            () =>
                (L: LuaAddress): number => {
                    // Only reference boxes hold a reference index, and those are exactly one pointer wide.
                    const userdata = this.lua_touserdata(L, 1)
                    if (userdata && this.lua_rawlen(L, 1) === BigInt(PointerSize)) {
                        this.unref(this.readPointer(userdata))
                    }
                    return LuaReturn.Ok
                },
            'ii',
        )
    }

    private toLString(raw: (L: LuaAddress, idx: number, len: number) => number, L: LuaAddress, idx: number, len: number | null): string {
        const lengthPointer = len ?? this.sizeScratch
        const pointer = raw(L, idx, lengthPointer)
        return pointer ? this.readString(pointer, this.readPointer(lengthPointer)) : ''
    }

    public lua_resetthread(L: LuaAddress): LuaReturn {
        return this.lua_closethread(L, null)
    }

    /** Deprecated in Lua 5.5; kept as a no-op so the JS API surface stays. */
    public lua_setcstacklimit(_L: LuaAddress, _limit: number): number {
        return 0
    }

    public luaL_openlibs(L: LuaAddress): void {
        this.luaL_openselectedlibs(L, -1, 0)
    }

    /**
     * lua_gc is variadic: the wasm32 ABI passes `...` as a pointer to the arguments laid out in
     * memory, and every argument lua_gc reads is 32 bit.
     */
    public lua_gc(L: LuaAddress, what: number, a: number, b: number): number {
        this.writePointer(this.gcArgsScratch, a)
        this.writePointer(this.gcArgsScratch + PointerSize, b)
        return this.rawLuaGc(L, what, this.gcArgsScratch)
    }

    public lua_remove(luaState: LuaAddress, index: number): void {
        this.lua_rotate(luaState, index, -1)
        this.lua_pop(luaState, 1)
    }

    public lua_pop(luaState: LuaAddress, count: number): void {
        this.lua_settop(luaState, -count - 1)
    }

    public luaL_getmetatable(luaState: LuaAddress, name: string): LuaType {
        return this.lua_getfield(luaState, LUA_REGISTRYINDEX, name)
    }

    public lua_yield(luaState: LuaAddress, count: number): number {
        return this.lua_yieldk(luaState, count, 0, null)
    }

    public lua_upvalueindex(index: number): number {
        return LUA_REGISTRYINDEX - index
    }

    public ref(data: unknown): number {
        const existing = this.referenceIndexes.get(data as WeakKey)
        if (existing !== undefined) {
            this.refCounts[existing - 1]++
            return existing
        }

        // The WeakMap goes first: it throws on a primitive, and that must not consume a slot.
        const index = this.firstFreeReference || this.refValues.length + 1
        this.referenceIndexes.set(data as WeakKey, index)
        if (index === this.firstFreeReference) {
            this.firstFreeReference = -this.refCounts[index - 1]
        }
        this.refValues[index - 1] = data
        this.refCounts[index - 1] = 1
        if (index > this.highestReference) {
            this.highestReference = index
        }

        this.lastRefIndex = index

        return index
    }

    public unref(index: number): void {
        const count = this.refCounts[index - 1]
        if (!(count > 0)) {
            return
        }
        if (count > 1) {
            this.refCounts[index - 1] = count - 1
            return
        }

        this.referenceIndexes.delete(this.refValues[index - 1] as WeakKey)
        this.refValues[index - 1] = undefined
        this.refCounts[index - 1] = -this.firstFreeReference
        this.firstFreeReference = index
        if (index === this.highestReference) {
            while (this.highestReference > 0 && this.refCounts[this.highestReference - 1] <= 0) {
                this.highestReference--
            }
            if (this.refValues.length > 256 && this.highestReference < this.refValues.length / 2) {
                this.trimReferences()
            }
        }
    }

    private trimReferences(): void {
        // Only shrinks by at least half, amortizing the free-list rebuild. Live indices never move:
        // Lua userdata and other states hold them.
        this.refValues.length = this.highestReference
        this.refCounts.length = this.highestReference
        this.firstFreeReference = 0
        for (let index = this.highestReference; index > 0; index--) {
            if (this.refCounts[index - 1] <= 0) {
                this.refCounts[index - 1] = -this.firstFreeReference
                this.firstFreeReference = index
            }
        }
    }

    public getRef(index: number): unknown {
        return this.refCounts[index - 1] > 0 ? this.refValues[index - 1] : undefined
    }

    /**
     * Pushes a userdata holding a reference to `target`: one pointer sized slot with the reference
     * index, a layout shared only with {@link getReferenceBox} and {@link referenceGcFunction}.
     *
     * The reference is the caller's to release until the box gets a metatable with that `__gc`,
     * which hands ownership to Lua.
     * @returns the reference index, which also identifies the box in a push cache.
     */
    public pushReferenceBox(L: LuaAddress, target: unknown): number {
        const index = this.ref(target)
        const userDataPointer = this.lua_newuserdatauv(L, PointerSize, 0)
        this.writePointer(userDataPointer, index)
        return index
    }

    /**
     * The JS value boxed in the userdata at `index`, or undefined. Without `metatableName` the
     * metatable check is skipped, for callers that already know what they are looking at.
     */
    public getReferenceBox(L: LuaAddress, index: number, metatableName?: string): unknown {
        const userDataPointer = metatableName === undefined ? this.lua_touserdata(L, index) : this.luaL_testudata(L, index, metatableName)
        return userDataPointer ? this.getRef(this.readPointer(userDataPointer)) : undefined
    }

    /**
     * Whether the function at `level` of `L`'s call stack is a pushed JS function. Level 0 is the
     * running function, or the one a dead coroutine stopped in.
     */
    public isJsFunctionAt(L: LuaAddress, level: number): boolean {
        if (!this.jsFunctionCFunction || !this.lua_getstack(L, level, this.debugScratch)) {
            return false
        }
        this.lua_getinfo(L, 'f', this.debugScratch)
        const found = this.lua_tocfunction(L, -1) === this.jsFunctionCFunction
        this.lua_pop(L, 1)
        return found
    }

    /** The parameters the function at `index` declares; always 0 for a C function. */
    public parameterCount(L: LuaAddress, index: number): number {
        this.lua_pushvalue(L, index)
        this.lua_getinfo(L, '>u', this.debugScratch)
        return this.heap[this.debugScratch + LUA_DEBUG_NPARAMS]
    }

    /** The index {@link ref} holds for `data`, without taking a count. */
    public getRefIndex(data: unknown): number | undefined {
        return this.referenceIndexes.get(data as WeakKey)
    }

    // For tests.
    public getLastRefIndex(): number | undefined {
        return this.lastRefIndex
    }

    public printRefs(log = console.log): void {
        for (let index = 1; index <= this.refValues.length; index++) {
            if (this.refCounts[index - 1] > 0) {
                log(index, this.refValues[index - 1])
            }
        }
    }

    // Never cache this: heap growth replaces the buffer and Emscripten reassigns HEAPU8.
    private get heap(): Uint8Array {
        return this.emscripten.HEAPU8
    }

    private acquireStringBuffer(size: number): number {
        if (size > REUSABLE_STRING_BUFFER_LIMIT || this.stringBufferLent) {
            // malloc(0) may return null, which would read as a failure.
            const pointer = this.emscripten._malloc(size || 1)
            if (!pointer) {
                throw new Error(`failed to allocate ${size} bytes for a string`)
            }
            return pointer
        }

        if (size > this.stringBufferCapacity) {
            let capacity = Math.max(INITIAL_STRING_BUFFER_SIZE, this.stringBufferCapacity)
            while (capacity < size) {
                capacity = Math.min(REUSABLE_STRING_BUFFER_LIMIT, capacity * 2)
            }
            const pointer = this.emscripten._realloc(this.stringBuffer, capacity)
            if (!pointer) {
                throw new Error(`failed to allocate ${capacity} bytes for the string buffer`)
            }
            this.stringBuffer = pointer
            this.stringBufferCapacity = capacity
            this.stringBufferView = undefined
        }

        return this.stringBuffer
    }

    private releaseStringBuffer(pointer: number): void {
        if (pointer !== this.stringBuffer) {
            this.emscripten._free(pointer)
        }
    }

    /**
     * For a binding whose last argument is a `lua_Integer`: a BigInt goes to the C API, a safe
     * integer number to its double taking `wasmoon_` twin in src/native/wasmoon.c, sparing the
     * BigInt conversion.
     */
    protected withIntegerArgument(name: string, twoArguments = false): (...args: any[]) => any {
        const bigintBinding = this.exported(name)
        const numberBinding = this.exported(name.replace('lua_', 'wasmoon_'))

        return (a: any, b: any, c?: any): any => {
            const n = twoArguments ? b : c
            if (typeof n === 'bigint') {
                return bigintBinding(a, b, c)
            }
            if (!Number.isSafeInteger(n)) {
                throw new RangeError(`${n} is not a safe integer; pass a BigInt for the full lua_Integer range`)
            }
            return numberBinding(a, b, c)
        }
    }

    /** For a function that takes and returns only numbers, the raw export is the binding itself. */
    protected exported(name: string): (...args: any[]) => any {
        const raw = (this.emscripten as unknown as Record<string, unknown>)[`_${name}`]
        if (typeof raw !== 'function') {
            throw new Error(`the wasm module does not export '${name}'`)
        }
        return raw as (...args: any[]) => any
    }

    /** Wraps a C API export that takes strings, avoiding Emscripten's ccall overhead. */
    protected wrapWithStringArguments(raw: (...args: any[]) => any, signature: string): (...args: any[]) => any {
        const emscripten = this.emscripten
        const returnsString = signature[0] === 's'
        const modes = Array.from(signature.slice(1), (letter) =>
            letter === 's' ? StringArgument.Cached : letter === 'S' ? StringArgument.Uncached : StringArgument.None,
        )

        const general = (...args: any[]): any => {
            let stack = 0
            let owned: number[] | undefined
            try {
                for (let i = 1; i < modes.length; i++) {
                    const mode = modes[i]
                    if (!mode) {
                        continue
                    }
                    const value = args[i]
                    const pointer = this.toCString(value, mode)
                    if (pointer >= 0) {
                        args[i] = pointer
                    } else if (value.length > STACK_STRING_LIMIT) {
                        const allocated = emscripten.stringToNewUTF8(value)
                        ;(owned ??= []).push(allocated)
                        args[i] = allocated
                    } else {
                        stack ||= emscripten.stackSave()
                        args[i] = emscripten.stringToUTF8OnStack(value)
                    }
                }
                const result = raw(...args)
                return returnsString ? emscripten.UTF8ToString(result) : result
            } finally {
                if (stack) {
                    emscripten.stackRestore(stack)
                }
                if (owned) {
                    for (const allocated of owned) {
                        emscripten._free(allocated)
                    }
                }
            }
        }

        // The hot fixed-name shapes skip try/finally and rest args on cache hits.
        if (signature === 'nns') {
            return (a: any, b: any): any => {
                const pointer = this.toCString(b, StringArgument.Cached)
                return pointer >= 0 ? raw(a, pointer) : general(a, b)
            }
        }
        if (signature === 'nnns') {
            return (a: any, b: any, c: any): any => {
                const pointer = this.toCString(c, StringArgument.Cached)
                return pointer >= 0 ? raw(a, b, pointer) : general(a, b, c)
            }
        }
        return general
    }

    /**
     * Returns -1 when the caller has to put the string in scratch space. Cached pointers live as long
     * as the module, so they stay valid across reentrant calls from metamethods.
     */
    private toCString(value: unknown, mode: StringArgument): number {
        // Nullish is a null pointer, not the text "null"; a number already is a pointer.
        if (value === null || value === undefined) {
            return 0
        }
        if (typeof value === 'number') {
            return value
        }

        // Before the lookup: hashing a long string costs more than caching saves.
        const text = value as string
        if (mode === StringArgument.Uncached || text.length > C_STRING_CACHE_MAX_LENGTH) {
            return -1
        }
        const cached = this.cStringCache.get(text)
        if (cached !== undefined) {
            return cached
        }
        if (this.cStringCache.size >= C_STRING_CACHE_LIMIT) {
            return -1
        }

        const pointer = this.emscripten.stringToNewUTF8(text)
        this.cStringCache.set(text, pointer)
        return pointer
    }
}

// Fixed-arity calls avoid a temporary array; common keys fit in eight bytes.
function decodeAscii(heap: Uint8Array, pointer: number, length: number): string {
    switch (length) {
        case 1:
            return String.fromCharCode(heap[pointer])
        case 2:
            return String.fromCharCode(heap[pointer], heap[pointer + 1])
        case 3:
            return String.fromCharCode(heap[pointer], heap[pointer + 1], heap[pointer + 2])
        case 4:
            return String.fromCharCode(heap[pointer], heap[pointer + 1], heap[pointer + 2], heap[pointer + 3])
        case 5:
            return String.fromCharCode(heap[pointer], heap[pointer + 1], heap[pointer + 2], heap[pointer + 3], heap[pointer + 4])
        case 6:
            return String.fromCharCode(
                heap[pointer],
                heap[pointer + 1],
                heap[pointer + 2],
                heap[pointer + 3],
                heap[pointer + 4],
                heap[pointer + 5],
            )
        case 7:
            return String.fromCharCode(
                heap[pointer],
                heap[pointer + 1],
                heap[pointer + 2],
                heap[pointer + 3],
                heap[pointer + 4],
                heap[pointer + 5],
                heap[pointer + 6],
            )
        case 8:
            return String.fromCharCode(
                heap[pointer],
                heap[pointer + 1],
                heap[pointer + 2],
                heap[pointer + 3],
                heap[pointer + 4],
                heap[pointer + 5],
                heap[pointer + 6],
                heap[pointer + 7],
            )
        default: {
            const codes = new Array<number>(length)
            for (let index = 0; index < length; index++) {
                codes[index] = heap[pointer + index]
            }
            return String.fromCharCode.apply(null, codes)
        }
    }
}

/** `text` must be ASCII and as long as the bytes being compared. */
function isAsciiAt(text: string, heap: Uint8Array, pointer: number): boolean {
    for (let index = 0; index < text.length; index++) {
        if (text.charCodeAt(index) !== heap[pointer + index]) {
            return false
        }
    }
    return true
}

/**
 * Each callback result satisfies a single read: once it is consumed the read ends, so the next one
 * asks again instead of blocking for a whole buffer of input. An empty string means EOF.
 */
function createInputReader(reader?: () => string | null | undefined): (() => number | null) | null {
    if (!reader) {
        return null
    }

    let pending: Uint8Array | undefined
    let offset = 0

    return (): number | null => {
        if (pending === undefined) {
            const input = reader() ?? ''
            if (typeof input !== 'string') {
                throw new Error('stdin must return a string')
            }
            pending = textEncoder.encode(input)
            offset = 0
        }

        if (offset >= pending.length) {
            // Ends this read; the next one asks the callback again.
            pending = undefined
            return null
        }

        return pending[offset++]
    }
}

// Emscripten hands output over a byte at a time, so it is reassembled before decoding.
const INITIAL_OUTPUT_CAPACITY = 256
// A buffer grown past this shrinks back to it after the line, so one huge `io.write` is not retained
// forever, without making long lines in a loop regrow from the initial size every time.
const MAX_RETAINED_OUTPUT_CAPACITY = 64 * 1024

function createOutputWriter(writer?: (content: string) => void): ((charCode: number | null) => void) | null {
    if (!writer) {
        return null
    }

    // Its own decoder: a mid-line flush can split a multi byte character across two decodes.
    const decoder = new TextDecoder()
    let buffer = new Uint8Array(INITIAL_OUTPUT_CAPACITY)
    let length = 0
    let flushScheduled = false

    const emit = (endOfLine: boolean): void => {
        // Only a CR right before the line break is part of the terminator; elsewhere it is content.
        if (endOfLine && length > 0 && buffer[length - 1] === 13) {
            length--
        }
        // Only a line end is surely a character boundary; otherwise the decoder keeps the partial one.
        const content = decoder.decode(buffer.subarray(0, length), { stream: !endOfLine })
        length = 0
        if (buffer.length > MAX_RETAINED_OUTPUT_CAPACITY) {
            buffer = new Uint8Array(MAX_RETAINED_OUTPUT_CAPACITY)
        }
        // An empty line is worth reporting, an incomplete character is not.
        if (endOfLine || content.length > 0) {
            writer(content)
        }
    }

    return (charCode: number | null): void => {
        if (charCode === null || charCode === 10) {
            emit(true)
            return
        }

        if (length === buffer.length) {
            const grown = new Uint8Array(buffer.length * 2)
            grown.set(buffer)
            buffer = grown
        }
        buffer[length++] = charCode

        if (!flushScheduled) {
            flushScheduled = true
            // Otherwise output without a trailing newline (a prompt) would sit here forever. A
            // microtask keeps it on one line with the rest of the current run's output.
            queueMicrotask(() => {
                flushScheduled = false
                if (length > 0) {
                    emit(false)
                }
            })
        }
    }
}
