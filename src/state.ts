import LuaGarbageCollector from './gc'
import Marshaller from './marshaller'
import type LuaModule from './module'
import Thread from './thread'
import ClassTypeExtension from './type-extensions/class'
import DefinedTypeExtension from './type-extensions/defined'
import createErrorType from './type-extensions/error'
import createFunctionType from './type-extensions/function'
import createNullType from './type-extensions/null'
import createPromiseType from './type-extensions/promise'
import createProxyType from './type-extensions/proxy'
import createTableType from './type-extensions/table'
import createUserdataType from './type-extensions/userdata'
import {
    type CreateStateOptions,
    LUA_REGISTRYINDEX,
    type LuaAddress,
    type LuaClass,
    type LuaClassOptions,
    type LuaDoOptions,
    type LuaInjectName,
    type LuaLimits,
    type LuaMemoryOptions,
    LuaReturn,
    type LuaRunOptions,
    LuaType,
    type LuaTypeDefinition,
    resolveLibraryMask,
} from './types'

/**
 * Memory accounting for a state created with `memory.trace` or `memory.max`. Without either
 * `state.memory` is undefined, so the absence is a type error rather than a runtime one.
 */
export interface LuaMemory {
    /** Bytes currently allocated by this state. */
    readonly used: number
    /** Allocation ceiling in bytes, or undefined for unlimited. */
    max: number | undefined
}

interface CreatedState {
    address: LuaAddress
    memory?: LuaMemory
    allocatorFunctionPointer?: number
}

/**
 * Tracing needs its own allocator, which has to exist before `lua_newstate`, so this runs ahead
 * of the constructor body rather than branching around `super()` twice.
 */
function createAddress(cmodule: LuaModule, memory: LuaMemoryOptions | undefined): CreatedState {
    // A cap can only be enforced by the tracing allocator, so asking for one asks for tracing.
    if (!memory?.trace && memory?.max === undefined) {
        return { address: cmodule.luaL_newstate() }
    }

    const stats = { used: 0, max: memory.max }
    const allocatorFunctionPointer = cmodule.addFunction((_userData: number, pointer: number, oldSize: number, newSize: number): number => {
        if (newSize === 0) {
            if (pointer) {
                stats.used -= oldSize
                cmodule.emscripten._free(pointer)
            }
            return 0
        }

        const endMemoryDelta = pointer ? newSize - oldSize : newSize
        const endMemory = stats.used + endMemoryDelta

        if (newSize > oldSize && stats.max && endMemory > stats.max) {
            return 0
        }

        const reallocated = cmodule.emscripten._realloc(pointer, newSize)
        if (reallocated) {
            stats.used = endMemory
        }
        return reallocated
    }, 'iiiii')

    const address = cmodule.lua_newstate(
        allocatorFunctionPointer,
        null,
        ((Date.now() >>> 0) ^ Math.floor(Math.random() * 0x100000000)) >>> 0,
    )
    if (!address) {
        cmodule.removeFunction(allocatorFunctionPointer)
        // A cap the state cannot even be built under is the overwhelmingly likely cause, and it is
        // the one thing the caller can act on.
        throw new Error(
            memory.max === undefined
                ? 'lua_newstate returned a null pointer'
                : `a memory.max of ${memory.max} bytes is too small to create a Lua state`,
        )
    }

    return { address, memory: stats, allocatorFunctionPointer }
}

/**
 * An independent Lua state: its globals, its standard libraries and its main thread.
 *
 * Created through `runtime.createState()`. Several states can share one runtime, and closing one
 * does not affect the others.
 */
export default class LuaState extends Thread {
    /** Present only when the state was created with `memory.trace` or `memory.max`. */
    public readonly memory: LuaMemory | undefined
    public readonly gc: LuaGarbageCollector

    private readonly allocatorFunctionPointer: number | undefined
    private readonly idleAsyncThreads: { thread: Thread; reference: number }[] = []

    public constructor(cmodule: LuaModule, options: CreateStateOptions = {}) {
        const { libs = true, objects = 'proxy', inject = false, memory, limits, gc, onWarn } = options
        const injects = (name: LuaInjectName): boolean => inject === true || (inject !== false && inject.includes(name))
        if (objects !== 'proxy' && objects !== 'copy') {
            throw new TypeError(`unknown objects option '${String(objects)}', expected proxy or copy`)
        }

        const created = createAddress(cmodule, memory)
        const marshaller = new Marshaller()
        super(cmodule, marshaller, created.address)

        this.memory = created.memory
        this.allocatorFunctionPointer = created.allocatorFunctionPointer
        this.onWarn = onWarn
        // A copy, so that the caller's object and `state.limits` can change independently.
        this.defaultLimits = { ...limits }

        if (this.isClosed()) {
            throw new Error('Lua state could not be created (probably due to lack of memory)')
        }
        cmodule.states.set(this.address, this)

        try {
            this.gc = new LuaGarbageCollector(this, gc)

            // Each takes what it needs from the ones before it: a metatable's functions are pushed
            // through the function extension, and its tables through the table one.
            marshaller.objects = objects
            marshaller.tables = createTableType(this)
            marshaller.functions = createFunctionType(this, { onAsyncError: options.onAsyncError })
            marshaller.opaques = createUserdataType(this)
            marshaller.proxies = createProxyType(this)
            // Contains the :await functionality.
            marshaller.promises = createPromiseType(this, injects('Promise'))
            marshaller.errors = createErrorType(this, injects('Error'))
            if (injects('null')) {
                marshaller.nulls = createNullType(this)
            }

            const libraryMask = resolveLibraryMask(libs)
            if (libraryMask !== 0) {
                this.module.luaL_openselectedlibs(this.address, libraryMask, 0)
            }

            if (injects('async')) {
                marshaller.functions.injectAsync()
            }
        } catch (error) {
            // An option that turned out to be invalid, found after the Lua state it was for had
            // been created: nobody is handed this object, so nobody else could ever close it.
            this.close()
            throw error
        }
    }

    /**
     * The limits every run on this state starts under: a `doString` or `doFile`, a call of a Lua
     * function from JS, and the runs `state.async`, Lua's `async` and a promise reaction start.
     * What a run is given itself (`doString(code, { timeout })`) goes over these field by field.
     *
     * Read when a run starts, so assigning it, or a field of it, changes the runs that start
     * afterwards and leaves the ones under way alone.
     */
    public get limits(): LuaLimits {
        return this.defaultLimits
    }

    public set limits(limits: LuaLimits | undefined) {
        this.defaultLimits = { ...limits }
    }

    /**
     * Executes Lua code from a string asynchronously.
     * @returns A Promise that resolves to the result returned by the Lua script execution. Nothing
     * checks it against `T`, which only saves the caller a cast.
     */
    public doString<T = any>(script: string, options?: LuaDoOptions): Promise<T> {
        return this.runAnchored((thread) => {
            thread.loadString(script, options)
            return 0
        }, options)
    }

    /**
     * Executes Lua code from a file asynchronously.
     * @returns A Promise that resolves to the result returned by the Lua script execution.
     */
    public doFile<T = any>(filename: string, options?: LuaDoOptions): Promise<T> {
        return this.runAnchored((thread) => {
            thread.loadFile(filename, options)
            return 0
        }, options)
    }

    /**
     * Executes Lua code from a string synchronously. Nothing can suspend a synchronous run, so
     * `:await()` and a top level `coroutine.yield` are errors here.
     */
    public doStringSync<T = any>(script: string, options?: LuaDoOptions): T {
        return this.callByteCodeSync((thread) => thread.loadString(script, options), options)
    }

    /**
     * Executes Lua code from a file synchronously. Nothing can suspend a synchronous run, so
     * `:await()` and a top level `coroutine.yield` are errors here.
     */
    public doFileSync<T = any>(filename: string, options?: LuaDoOptions): T {
        return this.callByteCodeSync((thread) => thread.loadFile(filename, options), options)
    }

    /**
     * The asynchronous counterpart of a Lua function obtained from this state, as `async function`
     * is to `function`. Called directly a Lua function runs synchronously, and an `:await()` in it
     * is an error; what this returns starts it as a run of its own instead, and gives back a
     * promise of its first result.
     *
     * ```js
     * emitter.on('request', state.async(handler))
     * const body = await state.async(fetchPage, { timeout: 1000 })(url)
     * ```
     *
     * Each call is a run like a `doString`, under the state's {@link limits} with `options` over
     * them.
     */
    public async<T = any>(fn: (...args: any[]) => any, options?: LuaRunOptions): (...args: any[]) => Promise<T> {
        return this.marshaller.functions.async(fn, options) as (...args: any[]) => Promise<T>
    }

    /** Whether `value` is a Lua function obtained from this state, the kind {@link async} takes. */
    public isLuaFunction(value: unknown): value is (...args: any[]) => any {
        return this.marshaller.functions.isLuaFunction(value)
    }

    /**
     * Defines how a kind of JS value crosses into Lua, ahead of how it otherwise would.
     *
     * Without `toLua` the value crosses by reference: a userdata with a metatable named after the
     * type, carrying the metamethods given, which reads back as the same JS value.
     *
     * ```js
     * state.defineType({
     *     name: 'Point',
     *     match: (value) => value instanceof Point,
     *     metatable: { __tostring: (point) => `Point(${point.x}, ${point.y})` },
     * })
     * ```
     *
     * With `toLua` it is converted instead, and `fromLua` converts back what Lua returns:
     *
     * ```js
     * state.defineType({
     *     name: 'Map',
     *     match: (value) => value instanceof Map,
     *     toLua: (map) => copy(Object.fromEntries(map)),
     *     fromLua: (table) => new Map(Object.entries(table)),
     * })
     * ```
     *
     * Types are consulted before classes and before the built in handling, the most recently
     * defined first. See {@link LuaTypeDefinition}.
     */
    public defineType<T = any>(definition: LuaTypeDefinition<T>): void {
        this.assertNotClosed()
        this.marshaller.addType(new DefinedTypeExtension<T>(this, definition) as DefinedTypeExtension)
    }

    /**
     * Gives a class a metatable of its own in Lua. Its instances then cross by reference as
     * userdata named after the class, whose methods are called the way Lua calls methods, with
     * `:`, and the class itself crosses as a value that constructs when called and exposes its
     * static members.
     *
     * ```js
     * state.defineClass(Vector, { members: ['x', 'y', 'length', 'add'] })
     * state.set('Vector', Vector)
     * await state.doString('local v = Vector(3, 4) return v:add(v):length()')
     * ```
     *
     * An instance of a subclass uses the nearest class that was defined. See
     * {@link LuaClassOptions}.
     */
    public defineClass<T extends object>(ctor: LuaClass<T>, options?: LuaClassOptions<T>): void {
        this.assertNotClosed()
        if (this.marshaller.hasClass(ctor)) {
            throw new Error(`the class '${ctor.name}' is already defined in this state`)
        }
        this.marshaller.addClass(new ClassTypeExtension<T>(this, ctor, options) as unknown as ClassTypeExtension)
    }

    /** Retrieves the value of a global variable. */
    public get<T = any>(name: string): T {
        // Without this a read from a closed state returns whatever the freed memory now holds,
        // which is the one failure mode with nothing to notice it by.
        this.assertNotClosed()
        // getGlobal, spelled out: this is one of the calls the interop benchmarks measure, and the
        // frame in between showed up in them.
        const type = this.module.wasmoon_getglobal(this.address, name)
        if (type < LuaType.None) {
            this.throwPushedError(-type)
        }
        try {
            return this.getValue(-1, type)
        } finally {
            // Also when the value has no JS representation, which is an error with it still here.
            this.pop()
        }
    }

    /** Sets the value of a global variable. */
    public set(name: string, value: unknown): void {
        this.assertNotClosed()
        if (this.memory?.max !== undefined) {
            this.setUnderCap(name, value)
            return
        }
        this.pushValue(value)
        // setGlobal, spelled out as in get.
        const status = this.module.wasmoon_setglobal(this.address, name)
        if (status !== LuaReturn.Ok) {
            this.throwPushedError(status)
        }
    }

    /**
     * {@link set} on a state with a cap on its memory, where a value that does not fit fails while
     * it is being pushed: only a protected call turns that into an error. Apart from `set`, which
     * stays small enough to be inlined into its callers that way.
     */
    private setUnderCap(name: string, value: unknown): void {
        this.callProtected(() => {
            this.pushValue(value)
            this.module.lua_setglobal(this.address, name)
        })
    }

    public getTable(name: string, callback: (index: number) => void): void {
        this.assertNotClosed()
        const startStackTop = this.getTop()
        const type = this.getGlobal(name)
        try {
            if (type !== LuaType.Table) {
                throw new TypeError(`Unexpected type in ${name}. Expected ${LuaType[LuaType.Table]}. Got ${LuaType[type]}.`)
            }
            callback(startStackTop + 1)
        } finally {
            // Nothing to check or rewind on a state the callback closed, the same as the do* paths.
            if (!this.isClosed()) {
                // +1 for the table
                if (this.getTop() !== startStackTop + 1) {
                    this.warn(`getTable: expected stack size ${startStackTop + 1} got ${this.getTop()}`)
                }
                this.setTop(startStackTop)
            }
        }
    }

    /**
     * Closes the state and frees everything it owns. Safe to call more than once.
     *
     * Called by a function that Lua is in the middle of calling, the state is closed to everything
     * from then on, but its memory is only freed once that call has unwound: the script goes on
     * to wherever it stops by itself, with every use of the state from JS refused. The call that
     * was under way ends as its kind does: a synchronous one returns what the script returned, and
     * an asynchronous one is rejected, as every pending run of a state that closes is.
     */
    public override close(): void {
        if (this.isClosed()) {
            return
        }

        super.close()
        this.idleAsyncThreads.length = 0

        // Anything on the wasm stack may be this state's own Lua, about to return into memory
        // `lua_close` frees. A microtask only runs once the JS stack, and so that one, is empty.
        if (this.module.stackSave() === this.module.mainStackPointer) {
            this.free()
        } else {
            queueMicrotask(() => this.free())
        }
    }

    private free(): void {
        // Only the state itself needs closing: its threads go with it. Still registered while it
        // does, because closing runs the finalizers, and one that calls a JS function is looked up
        // there like any other call.
        try {
            this.module.lua_close(this.address)
        } finally {
            this.module.states.delete(this.address)
            if (this.allocatorFunctionPointer) {
                this.module.removeFunction(this.allocatorFunctionPointer)
            }
        }
    }

    private callByteCodeSync(loader: (thread: Thread) => void, options?: LuaRunOptions): any {
        // Ahead of the stack bookkeeping below rather than left to the loader, so that a closed
        // state is refused before anything reads or rewinds the freed one.
        this.assertNotClosed()

        // Runs on the main thread so the script sees itself as the main coroutine, the way the
        // reference implementation behaves. That makes leftovers outlive the call, hence the rewind.
        const startStackTop = this.getTop()
        try {
            loader(this)
            return this.runSync(0, options)[0]
        } finally {
            // Closing runs the state's own teardown, which leaves nothing here to rewind.
            if (!this.isClosed()) {
                this.setTop(startStackTop)
            }
        }
    }

    /**
     * Runs what `prepare` leaves on an anchored coroutine -- reusing up to a few idle ones so
     * sequential async runs skip `lua_newthread` and registry churn -- and returns its first result.
     */
    public runAnchored(prepare: (thread: Thread) => number, options?: LuaRunOptions, nilAsUndefined = false): Promise<any> {
        if (this.isClosed()) {
            return Promise.reject(new Error('the Lua state is closed'))
        }
        const entry = this.idleAsyncThreads.pop() ?? this.newAnchoredThread()
        let argCount: number
        try {
            argCount = prepare(entry.thread)
        } catch (error) {
            this.releaseAsyncThread(entry, true)
            return Promise.reject(error)
        }
        // A failed run closes its thread, which is dropped rather than put back with the idle ones.
        return Thread.runDisposable(entry.thread, argCount, options).then(
            (values) => {
                this.releaseAsyncThread(entry, false)
                const first = values[0]
                return nilAsUndefined ? (first ?? undefined) : first
            },
            (error) => {
                this.releaseAsyncThread(entry, true)
                throw error
            },
        )
    }

    private releaseAsyncThread(entry: { thread: Thread; reference: number }, failed: boolean): void {
        if (!failed && !this.isClosed() && this.idleAsyncThreads.length < 4) {
            entry.thread.setTop(0)
            this.idleAsyncThreads.push(entry)
            return
        }
        entry.thread.close()
        if (!this.isClosed()) {
            this.module.luaL_unref(this.address, LUA_REGISTRYINDEX, entry.reference)
        }
    }
}
