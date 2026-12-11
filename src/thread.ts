import { copy, LuaMarshalled } from './marshal.js'
import type Marshaller from './marshaller.js'
import type LuaModule from './module.js'
import MultiReturn from './multireturn.js'
import {
    defaultWarnHandler,
    LUA_MULTRET,
    LUA_REGISTRYINDEX,
    type LuaAddress,
    LuaError,
    LuaEventMasks,
    type LuaGetCache,
    LuaInstructionLimitError,
    LuaInterruptError,
    type LuaLimits,
    type LuaLoadOptions,
    type LuaPushCache,
    type LuaResumeResult,
    LuaReturn,
    type LuaRunOptions,
    LuaType,
    type LuaWarnHandler,
    PointerSize,
} from './types.js'
import { isEmscriptenUnwind } from './utils.js'
import { limitError, settleOrInterrupt, yieldToEventLoop } from './async.js'

/** The {@link LuaLimits} of a run in progress, with the timeout resolved to a deadline. */
export interface ActiveLimits {
    /** Absolute timestamp, as returned by `Date.now()`. */
    deadline?: number | undefined
    maxInstructions?: number | undefined
    signal?: AbortSignal | undefined
    /**
     * Set on the first interrupt, which a script may catch with `pcall`. From then on the hook
     * fires on every instruction, so no loop of `pcall`s can keep the run alive.
     */
    interrupted?: boolean
}

const INSTRUCTION_HOOK_COUNT = 1000

const LUA_INTEGER_BITS = 64

const TRACEBACK_HEADER = 'stack traceback:'

/** LUA_MINSTACK from lua.h: the free slots a C function is guaranteed. */
const LUA_MINSTACK = 20
/** Values pushed without lua_checkstack, leaving the rest of LUA_MINSTACK for what each push uses on the way. */
const UNCHECKED_PUSHES = 8

const NO_RESTORE = (): void => undefined
/**
 * Shared by every idle thread, since a JS callback from a coroutine gets a new wrapper each time.
 * Frozen so a stray write throws.
 */
const NO_LIMITS: Readonly<ActiveLimits> = Object.freeze({})
const NO_DEFAULT_LIMITS: Readonly<LuaLimits> = Object.freeze({})

export default class Thread {
    public readonly address: LuaAddress
    /** The raw bindings, shared by every state and thread on the same runtime. */
    public readonly module: LuaModule
    /** Set on the root state; threads created from it delegate here, as does {@link warn}. */
    public onWarn: LuaWarnHandler | undefined
    /** How values cross between JS and Lua, shared by every thread on the same state. */
    public readonly marshaller: Marshaller
    protected readonly parent: Thread | undefined
    /** The state, or itself. Cached rather than walked: {@link isClosed} reads it on benchmarked hot paths. */
    protected readonly rootThread: Thread
    /** Backs `state.limits`; only meaningful on the state itself. */
    protected defaultLimits: LuaLimits = NO_DEFAULT_LIMITS
    private closed = false
    private running = false
    private rejectRun: (() => void) | undefined
    private hookCount = INSTRUCTION_HOOK_COUNT
    private active: ActiveLimits = NO_LIMITS
    private instructionsUsed = 0
    /**
     * Held here rather than pushed into Lua: see {@link LuaModule.interruptToken}. Written on the
     * active run, since the hook can fire on a coroutine Lua created.
     */
    private pendingInterrupt: LuaInterruptError | undefined
    /**
     * Lua disables the hook while it runs and re-enables it on return, which a hook that raises
     * never does (only a `pcall` restores it). Such a thread has no working hook, so it must not
     * be reset and run under a limit again.
     */
    public hookLost = false
    /**
     * The {@link LuaError} a JS function last re-raised in this run, so the error it ends can
     * continue its traceback (see {@link raise}). Per run, since interleaved runs would see each
     * other's on the module; weak, since a script that catches it leaves nothing to clear it.
     */
    private rethrown: WeakRef<LuaError> | undefined
    private closeListeners: Set<() => void> | undefined

    /** The limits of the run this thread is driving; read by `:await()` when it parks. */
    public get runLimits(): Readonly<ActiveLimits> {
        return this.active
    }

    public constructor(cmodule: LuaModule, marshaller: Marshaller, address: number, parent?: Thread) {
        this.module = cmodule
        this.marshaller = marshaller
        this.address = address
        this.parent = parent
        this.rootThread = parent ?? this
    }

    public newThread(): Thread {
        this.assertNotClosed()
        // The new thread stays on this stack; callers that keep theirs there (nested calls) would overflow it.
        this.ensureStack(1)
        const address = this.module.lua_newthread(this.address)
        if (!address) {
            throw new Error('lua_newthread returned a null pointer')
        }
        return new Thread(this.module, this.marshaller, address, this.rootThread)
    }

    /**
     * A new thread anchored in the registry instead of left on this thread's stack. `luaL_unref`
     * the reference to release it.
     */
    public newAnchoredThread(): { thread: Thread; reference: number } {
        const thread = this.newThread()
        const reference = this.module.luaL_ref(this.address, LUA_REGISTRYINDEX)
        return { thread, reference }
    }

    public resetThread(): void {
        this.assertNotClosed()
        const status = this.closeThread()
        if (this.hookLost) {
            this.setTop(0)
            throw new Error(
                'a thread that a limit interrupted cannot be reset, because no limit could be enforced on it again: use a new one',
            )
        }
        this.assertOk(status)
    }

    /** @param options.mode defaults to `'t'`. See {@link LuaLoadOptions.mode}. */
    public loadString(luaCode: string, options?: LuaLoadOptions): void {
        this.assertNotClosed()
        // Lua copies the chunk while loading, so the shared buffer needs no allocation of its own.
        this.assertOk(
            this.module.withCString(luaCode, (pointer, size) =>
                this.module.luaL_loadbufferx(this.address, pointer, size, options?.name ?? pointer, options?.mode ?? 't'),
            ),
        )
    }

    /** @param options.mode defaults to `'t'`. See {@link LuaLoadOptions.mode}. */
    public loadFile(filename: string, options?: LuaLoadOptions): void {
        this.assertNotClosed()
        this.assertOk(this.module.luaL_loadfilex(this.address, filename, options?.mode ?? 't'))
    }

    /**
     * Raises a limit error in the coroutine running at `L`, from the debug or await hook.
     * {@link assertOk} recognises it by the pushed token.
     */
    public interruptWith(error: LuaInterruptError, L = this.address): number {
        ;(this.module.activeRun ?? this).pendingInterrupt = error
        this.module.lua_pushlightuserdata(L, this.module.interruptToken)
        return this.module.lua_error(L)
    }

    public resume(argCount = 0): LuaResumeResult {
        this.assertNotClosed()
        this.pendingInterrupt = undefined
        const module = this.module
        const dataPointer = module.resultCountScratch
        module.writePointer(dataPointer, 0)
        const previousRun = module.activeRun
        const previousCanSuspend = module.stackCanSuspend
        const calling = module.callingL
        module.activeRun = this
        module.stackCanSuspend = false
        module.callingL = 0
        let result: LuaReturn
        try {
            // Passing the enclosing coroutine as `from` makes Lua count Lua -> JS -> Lua as nested C
            // calls, so deep recursion ends in Lua's "C stack overflow" rather than a JS one.
            result = module.lua_resume(this.address, this.nestedIn(calling, previousRun), argCount, dataPointer)
        } finally {
            module.activeRun = previousRun
            module.stackCanSuspend = previousCanSuspend
            module.callingL = calling
        }
        if (result <= LuaReturn.Yield) {
            // Still alive, so a pcall caught any hook interrupt and restored the hook.
            this.hookLost = false
        }
        return { result, resultCount: module.readPointer(dataPointer) }
    }

    public getTop(): number {
        return this.module.lua_gettop(this.address)
    }

    public setTop(index: number): void {
        this.module.lua_settop(this.address, index)
    }

    public remove(index: number): void {
        return this.module.lua_remove(this.address, index)
    }

    public setField(index: number, name: string, value: unknown): void {
        index = this.absIndex(index)
        this.pushValue(value)
        this.module.lua_setfield(this.address, index, name)
    }

    /**
     * Runs the function and arguments on this thread's stack to completion; `:await()` can suspend
     * it. Uses the state's limits, overridden by `options`.
     *
     * A failed run leaves to-be-closed variables pending until {@link resetThread} closes them.
     */
    public run(argCount = 0, options?: LuaRunOptions): Promise<MultiReturn> {
        return this.runToEnd(argCount, options, false)
    }

    /**
     * {@link run} for a thread its owner drops on failure: what the error left pending is closed
     * here, while the run's limits still apply.
     */
    protected static runDisposable(thread: Thread, argCount: number, options?: LuaRunOptions): Promise<MultiReturn> {
        return thread.runToEnd(argCount, options, true)
    }

    private async runToEnd(argCount: number, options: LuaRunOptions | undefined, closeOnFailure: boolean): Promise<MultiReturn> {
        this.assertNotClosed()
        if (this.running) {
            throw new Error('the Lua thread is already running')
        }
        this.running = true
        let restore = NO_RESTORE
        try {
            restore = this.enterRun(options, false)
            return await this.watchRun(this.drive(argCount, options))
        } catch (error) {
            // Before restore(), so the run's limits still apply to the __close handlers.
            if (closeOnFailure) {
                this.closePending()
            }
            throw error
        } finally {
            this.rejectRun = undefined
            this.running = false
            restore()
        }
    }

    /**
     * Unlike `lua_pcall`, an error leaves a coroutine's stack intact (for the traceback), so its
     * to-be-closed variables stay pending until the coroutine is closed.
     */
    private closePending(): void {
        if (!this.isClosed()) {
            // Status ignored: the run already failed with its own error.
            this.closeThread()
        }
    }

    /**
     * Runs `lua_closethread`, calling the pending `__close` handlers. They run with JS frames
     * under them, so no `:await()` can suspend them.
     */
    public closeThread(): LuaReturn {
        this.assertNotClosed()
        const module = this.module
        const previousRun = module.activeRun
        const previousCanSuspend = module.stackCanSuspend
        const calling = module.callingL
        module.activeRun = this
        module.stackCanSuspend = false
        module.callingL = 0
        try {
            return module.lua_closethread(this.address, this.nestedIn(calling, previousRun))
        } finally {
            module.activeRun = previousRun
            module.stackCanSuspend = previousCanSuspend
            module.callingL = calling
        }
    }

    /**
     * The `from` coroutine for Lua's C-call nesting count: the one that called into JS, or failing
     * that the active run.
     */
    private nestedIn(calling: LuaAddress, previousRun: Thread | undefined): LuaAddress | null {
        const from = calling || previousRun?.address
        return from === undefined || from === this.address ? null : from
    }

    /** One close listener and promise per asynchronous entry, rather than one race per resume. */
    private watchRun(pending: Promise<MultiReturn>): Promise<MultiReturn> {
        return new Promise((resolve, reject) => {
            const onClose = (): void => reject(new Error('the Lua state is closed'))
            this.rejectRun = onClose
            const listeners = (this.rootThread.closeListeners ??= new Set())
            listeners.add(onClose)
            pending.then(
                (values) => {
                    listeners.delete(onClose)
                    resolve(values)
                },
                (error) => {
                    listeners.delete(onClose)
                    reject(error)
                },
            )
            if (this.isClosed()) {
                onClose()
            }
        })
    }

    /**
     * An `:await()` suspends the wasm stack inside the resume and continues there, so control comes
     * back here before the end only on a host yield.
     */
    private async drive(argCount: number, options?: LuaRunOptions): Promise<MultiReturn> {
        const module = this.module
        // Not the shared scratch slot: a suspended resume writes its count after other runs reused it.
        const nresPointer = module.emscripten._malloc(PointerSize)
        if (!nresPointer) {
            throw new Error('failed to allocate the result count slot of an async run')
        }
        try {
            let nextArgs = argCount
            for (;;) {
                this.assertNotClosed()
                this.pendingInterrupt = undefined
                const previousCanSuspend = module.stackCanSuspend
                const previousRun = module.activeRun
                const calling = module.callingL
                module.stackCanSuspend = module.jspiSupported
                module.activeRun = this
                module.callingL = 0
                const entryStackPointer = module.stackSave()
                module.writePointer(nresPointer, 0)
                let pending: Promise<LuaReturn> | LuaReturn
                try {
                    pending = module.suspendableResume(this.address, this.nestedIn(calling, previousRun), nextArgs, nresPointer)
                } finally {
                    // Restored now, not when a suspended run settles, so calls made while it is parked
                    // reuse the C stack rather than growing past it.
                    module.activeRun = previousRun
                    module.stackCanSuspend = previousCanSuspend
                    module.callingL = calling
                    module.stackRestore(entryStackPointer)
                }

                let result: LuaReturn
                try {
                    result = await pending
                } finally {
                    if (module.activeRun === this) {
                        module.activeRun = undefined
                        module.stackCanSuspend = false
                    }
                    module.stackRestore(module.mainStackPointer)
                }
                this.assertNotClosed()
                if (result <= LuaReturn.Yield) {
                    this.hookLost = false
                }
                if (result !== LuaReturn.Yield) {
                    this.assertOk(result)
                    const interrupt = this.pendingInterrupt
                    if (interrupt) {
                        this.pendingInterrupt = undefined
                        throw interrupt
                    }
                    return this.getStackValues()
                }
                nextArgs = await this.handleHostYield(module.readPointer(nresPointer), options)
            }
        } finally {
            module.emscripten._free(nresPointer)
        }
    }

    /**
     * A host yield is a top-level `coroutine.yield`, never an await. Without `onYield` it gives the
     * event loop a turn. Returns how many values to resume with.
     */
    private async handleHostYield(resultCount: number, options?: LuaRunOptions): Promise<number> {
        const limit = this.limitReached()
        const values = !limit && options?.onYield ? this.getStackValues(this.getTop() - resultCount) : undefined
        if (resultCount > 0) {
            this.pop(resultCount)
        }
        if (limit) {
            throw limit
        }
        if (!options?.onYield) {
            await yieldToEventLoop()
            this.assertLimits()
            return 0
        }
        const outcome = await settleOrInterrupt(options.onYield(values!), this.active.signal, this.active.deadline)
        this.assertNotClosed()
        this.assertLimits()
        if (outcome.status !== 'fulfilled') {
            throw outcome.error
        }
        // A handler that answers with nothing resumes the yield with nothing, not with a nil.
        const nextArgCount = outcome.value === undefined ? 0 : this.pushReturnValues(outcome.value)
        // A handler that answers at once would otherwise never let a timer fire.
        const pause = this.module.scheduleAsync()
        if (pause) {
            await pause
        }
        this.assertLimits()
        return nextArgCount
    }

    /**
     * Pushes a JS function's return value as Lua results and returns the count: each element of a
     * {@link MultiReturn}, else one value. `undefined` is one nil, not nothing, so `type(f())` works.
     */
    public pushReturnValues(value: unknown): number {
        if (value instanceof MultiReturn) {
            const count = value.length
            if (count > UNCHECKED_PUSHES) {
                this.ensureStack(count + LUA_MINSTACK)
            }
            for (let i = 0; i < count; i++) {
                this.pushValue(value[i])
            }
            return count
        }
        this.pushValue(value)
        return 1
    }

    /**
     * Makes room for `count` more values on the stack. Lua does not bounds-check pushes: past the
     * guaranteed {@link LUA_MINSTACK} slots they overwrite whatever memory follows.
     */
    public ensureStack(count: number): void {
        if (!this.module.lua_checkstack(this.address, count)) {
            throw new RangeError(`the Lua stack cannot grow by ${count} more values`)
        }
    }

    /** {@link ensureStack} for `count` call arguments plus what pushing them needs; free for small counts. */
    public ensureArgumentStack(count: number): void {
        if (count > UNCHECKED_PUSHES) {
            this.ensureStack(count + LUA_MINSTACK)
        }
    }

    /**
     * Raises `error` (thrown by a JS function or a rejected promise) in this running coroutine. A
     * {@link LuaError} is raised as its original value and remembered so the traceback of the run
     * it ends continues from it: see {@link assertOk}.
     */
    public raise(error: unknown): number {
        const module = this.module
        this.pushValue(error)
        ;(module.activeRun ?? this).rethrown = error instanceof LuaError ? new WeakRef(error) : undefined
        return module.lua_error(this.address)
    }

    /**
     * Synchronous {@link run}; nothing can suspend it. Started inside another run, it also stays
     * within that run's limits.
     */
    public runSync(argCount = 0, options?: LuaRunOptions): MultiReturn {
        this.assertNotClosed()
        const restore = this.enterRun(options, true)
        try {
            const base = this.getTop() - argCount - 1
            this.pcall(argCount)
            return this.getStackValues(base)
        } finally {
            restore()
        }
    }

    public pop(count = 1): void {
        this.module.lua_pop(this.address, count)
    }

    public call(name: string, ...args: any[]): MultiReturn {
        this.assertNotClosed()
        const base = this.getTop()
        try {
            const type = this.getGlobal(name)
            if (type !== LuaType.Function) {
                throw new TypeError(`cannot call '${name}': expected a function, got ${LuaType[type]}`)
            }

            this.ensureArgumentStack(args.length)
            for (const arg of args) {
                this.pushValue(arg)
            }

            const restore = this.enterRun(undefined, true)
            try {
                this.pcall(args.length)
                return this.getStackValues(base)
            } finally {
                restore()
            }
        } finally {
            // A function that closed the state left no stack to rewind.
            if (!this.isClosed()) {
                this.setTop(base)
            }
        }
    }

    /** Pushes the global `name` and returns its type, throwing what an `__index` on the globals table raises. */
    public getGlobal(name: string): LuaType {
        const type = this.module.wasmoon_getglobal(this.address, name)
        if (type < LuaType.None) {
            this.throwPushedError(-type)
        }
        return type
    }

    /** Pops the value on top into the global `name`, throwing what a `__newindex` on the globals table raises. */
    public setGlobal(name: string): void {
        const status = this.module.wasmoon_setglobal(this.address, name)
        if (status !== LuaReturn.Ok) {
            this.throwPushedError(status)
        }
    }

    /**
     * Runs `body` inside a `lua_pcall`, for Lua API calls that can raise with nothing to catch it
     * (out of memory under a cap). Lua errors are thrown as {@link LuaError}, JS ones as they are.
     */
    protected callProtected(body: () => void): void {
        const status = this.protectedCall(body, 0)
        if (status !== LuaReturn.Ok) {
            this.throwPushedError(status)
        }
    }

    /**
     * Leaves the error value on top on failure. `body` runs as a C function, on its own stack: the
     * top `argCount` values are moved there, at indices 1 and up.
     */
    private protectedCall(body: () => void, argCount: number): LuaReturn {
        const { module, address: L } = this
        const previous = module.protectedBody
        let thrown: { error: unknown } | undefined
        module.protectedBody = (): void => {
            try {
                body()
            } catch (error) {
                if (isEmscriptenUnwind(error)) {
                    throw error
                }
                // A JS exception must not unwind the Lua frames in between; only Lua errors may.
                thrown = { error }
            }
        }
        const pointer = module.sharedFunction(
            'protected_body',
            () => (): number => {
                module.protectedBody!()
                return 0
            },
            'ii',
        )
        // Script code `body` reaches (a __tostring, a finalizer) has this JS frame under it, so it cannot suspend.
        const previousCanSuspend = module.stackCanSuspend
        module.stackCanSuspend = false
        let status: LuaReturn
        try {
            module.lua_pushcclosure(L, pointer, 0)
            if (argCount > 0) {
                module.lua_rotate(L, -(argCount + 1), 1)
            }
            status = module.lua_pcallk(L, argCount, 0, 0, 0, null)
        } finally {
            module.protectedBody = previous
            module.stackCanSuspend = previousCanSuspend
        }
        if (thrown !== undefined) {
            throw (thrown as { error: unknown }).error
        }
        return status
    }

    protected throwPushedError(status: LuaReturn): never {
        try {
            this.assertOk(status)
        } finally {
            this.pop()
        }
        throw new LuaError(status, `Lua Error(${LuaReturn[status]}/${status})`)
    }

    /** Not suspendable: an `:await()` reached through it is an error. */
    private pcall(argCount: number): void {
        const { module, address: L } = this
        this.pendingInterrupt = undefined
        // Only a message handler can capture the traceback; the frames are unwound once the call
        // returns. Skipped when the stack has no room for it.
        const handler = module.lua_checkstack(L, 1) ? this.getTop() - argCount : 0
        if (handler) {
            module.lua_pushcclosure(L, this.tracebackHandlerPointer(), 0)
            module.lua_rotate(L, handler, 1)
        }
        const previousRun = module.activeRun
        const previousCanSuspend = module.stackCanSuspend
        const calling = module.callingL
        const outerTraceback = module.pcallTraceback
        const outerRaisedByJs = module.pcallRaisedByJs
        module.activeRun = this
        module.stackCanSuspend = false
        module.callingL = 0
        module.pcallTraceback = undefined
        module.pcallRaisedByJs = false
        let status: LuaReturn
        let traceback: string | undefined
        let raisedByJs: boolean
        try {
            status = module.lua_pcallk(L, argCount, LUA_MULTRET, handler, 0, null)
        } finally {
            traceback = module.pcallTraceback
            raisedByJs = module.pcallRaisedByJs
            module.activeRun = previousRun
            module.stackCanSuspend = previousCanSuspend
            module.callingL = calling
            module.pcallTraceback = outerTraceback
            module.pcallRaisedByJs = outerRaisedByJs
        }
        // lua_pcall puts the flag back itself, which lua_resume does not.
        this.hookLost = false
        if (handler) {
            // A state the call closed is only freed once the JS stack unwinds, so this is still safe.
            this.remove(handler)
        }
        if (status !== LuaReturn.Ok) {
            this.fail(status, { traceback, raisedByJs })
        }
    }

    /**
     * The message handler of {@link pcall}. Passes what it saw back through the module and returns
     * the error value unchanged.
     */
    private tracebackHandlerPointer(): number {
        const module = this.module
        return module.sharedFunction(
            'traceback_handler',
            () =>
                (L: LuaAddress): number => {
                    // Level 0 is this handler, and level 1 the function that raised.
                    module.pcallRaisedByJs = module.isJsFunctionAt(L, 1)
                    const thread = module.threadFor(L)
                    let traceback: string | undefined
                    // Building the traceback can run out of memory, and an error in a message handler
                    // would replace the one being handled.
                    const status = thread.protectedCall(() => {
                        // One level more, for the function this body runs as.
                        module.luaL_traceback(L, L, null, 2)
                        traceback = module.lua_tolstring(L, -1, null)
                    }, 0)
                    if (status !== LuaReturn.Ok) {
                        thread.pop()
                    }
                    module.pcallTraceback = traceback
                    return 1
                },
            'ii',
        )
    }

    public getStackValues(start = 0): MultiReturn {
        const returns = this.getTop() - start
        const returnValues = new MultiReturn(returns)

        for (let i = 0; i < returns; i++) {
            returnValues[i] = this.getValue(start + i + 1)
        }

        return returnValues
    }

    public stateToThread(L: LuaAddress): Thread {
        const active = this.module.activeRun
        if (active?.address === L) {
            return active
        }
        if (L === this.address) {
            return this
        }
        return L === this.parent?.address ? this.parent : new Thread(this.module, this.marshaller, L, this.rootThread)
    }

    /**
     * Pushes a JS value as one Lua value. Non-primitives go through the state's {@link Marshaller},
     * which defines how `copy`, `proxy`, `opaque`, defined types and classes take precedence.
     */
    public pushValue(value: unknown, cache?: LuaPushCache): void {
        switch (typeof value) {
            case 'undefined':
                this.module.lua_pushnil(this.address)
                break
            case 'number':
                // 1e300 is integral but would wrap silently as an int64.
                if (Number.isSafeInteger(value)) {
                    this.module.lua_pushinteger(this.address, value)
                } else {
                    this.module.lua_pushnumber(this.address, value)
                }
                break
            case 'bigint':
                if (BigInt.asIntN(LUA_INTEGER_BITS, value) !== value) {
                    throw new RangeError(`bigint ${value} does not fit in a 64 bit Lua integer`)
                }
                this.module.lua_pushinteger(this.address, value)
                break
            case 'string':
                this.module.lua_pushstring(this.address, value)
                break
            case 'boolean':
                this.module.lua_pushboolean(this.address, value ? 1 : 0)
                break
            default:
                if (value instanceof Thread) {
                    // lua_xmove only works between threads of the same state.
                    if (value.rootThread !== this.rootThread) {
                        throw new TypeError('a coroutine cannot be pushed to another state than its own')
                    }
                    this.module.lua_pushthread(value.address)
                    if (value.address !== this.address) {
                        this.module.lua_xmove(value.address, this.address, 1)
                    }
                } else {
                    this.marshaller.push(this, value, cache)
                }
                break
        }
    }

    /** Sets a metatable on the Lua table at `index`, copied into a table unless wrapped another way. */
    public setMetatable(index: number, metatable: object): void {
        index = this.absIndex(index)

        // Non-table types share one metatable per type, so setting it here would change every such value.
        if (this.module.lua_type(this.address, index) !== LuaType.Table) {
            throw new TypeError('only a value copied into a Lua table can be given a metatable')
        }
        if (this.module.lua_getmetatable(this.address, index)) {
            this.pop(1)
            const name = this.getMetatableName(index)
            throw new Error(`data already has associated metatable: ${name || 'unknown name'}`)
        }

        this.pushValue(metatable instanceof LuaMarshalled ? metatable : copy(metatable))
        this.module.lua_setmetatable(this.address, index)
    }

    /** The `__name` of the metatable of the value at `index`, or undefined. */
    public getMetatableName(index: number): string | undefined {
        if (!this.module.lua_getmetatable(this.address, index)) {
            return undefined
        }

        // Looked up by address first, so no string crosses the boundary.
        let name = this.marshaller.owners.get(this.module.lua_topointer(this.address, -1))?.name
        if (name !== undefined) {
            this.pop(1)
            return name
        }

        if (this.module.lua_getfield(this.address, -1, '__name') === LuaType.String) {
            name = this.module.lua_tolstring(this.address, -1, null)
        }
        this.pop(2)
        return name
    }

    public getValue(index: number, inputType?: LuaType, cache?: LuaGetCache): any {
        const type: LuaType = inputType ?? this.module.lua_type(this.address, index)

        switch (type) {
            // nil is undefined; JS null only round-trips through the injected `null` sentinel.
            case LuaType.None:
            case LuaType.Nil:
                return undefined
            case LuaType.Number: {
                const value = this.module.lua_tonumberx(this.address, index, null)
                // Only an integer outside the safe range differs from its double, so most values need one wasm call.
                if (
                    (value >= -Number.MAX_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER) ||
                    !this.module.lua_isinteger(this.address, index)
                ) {
                    return value
                }
                return this.module.lua_tointegerx(this.address, index, null)
            }
            case LuaType.String:
                return this.module.lua_tolstring(this.address, index, null)
            case LuaType.Boolean:
                return Boolean(this.module.lua_toboolean(this.address, index))
            case LuaType.Thread:
                return this.stateToThread(this.module.lua_tothread(this.address, index))
            default:
                return this.marshaller.get(this, this.absIndex(index), type, cache)
        }
    }

    public close(): void {
        if (this.isClosed()) {
            return
        }

        this.closed = true
        this.rejectRun?.()

        if (this === this.rootThread) {
            const listeners = this.closeListeners
            this.closeListeners = undefined
            if (listeners) {
                for (const listener of listeners) {
                    listener()
                }
            }
        }
    }

    /** Notified once when this state closes, so an owner can drop its reference. Returns a function that removes the listener. */
    public onClose(listener: () => void): () => void {
        const root = this.rootThread
        ;(root.closeListeners ??= new Set()).add(listener)
        return () => {
            root.closeListeners?.delete(listener)
        }
    }

    public [Symbol.dispose](): void {
        this.close()
    }

    /**
     * Reports a library diagnostic. Resolved per call, so clearing a state's handler falls back to
     * the runtime's, then the console.
     */
    public warn(message: string, cause?: unknown): void {
        ;(this.rootThread.onWarn ?? this.module.onWarn ?? defaultWarnHandler)(message, cause)
    }

    /** For identity checks on values JS cannot represent. */
    public getPointer(index: number): LuaAddress {
        return this.module.lua_topointer(this.address, index)
    }

    public isClosed(): boolean {
        // A thread's parent is always the state, so this covers the whole chain in three field reads.
        return !this.address || this.closed || this.rootThread.closed
    }

    /**
     * Guards each call that begins a Lua operation: after `lua_close` the `lua_State` memory is
     * freed, so any use is a use-after-free.
     *
     * One check per operation, none per stack value: the primitives (`getTop`, `setTop`, `pop`,
     * `remove`, `pushValue`, `getValue`, ...) stay unguarded so extensions pay nothing, and every
     * method that puts them to work is guarded. A new method must pick a side.
     */
    public assertNotClosed(): void {
        if (this.isClosed()) {
            throw new Error('the Lua state is closed')
        }
    }

    /**
     * The value at `index` as `tostring` prints it. If its `__tostring` raises, the value reads as
     * it would without one.
     */
    public indexToString(index: number): string {
        const { module, address: L } = this
        // Without a __tostring no script code runs, so no protection is needed.
        if (module.luaL_getmetafield(L, index, '__tostring') === LuaType.Nil) {
            const str = module.luaL_tolstring(L, index, null)
            this.pop()
            return str
        }
        this.pop()
        module.lua_pushvalue(L, index)
        // A dead coroutine cannot make calls, and its error value is the common case here: convert
        // on the state's own thread instead.
        const caller = module.lua_status(L) > LuaReturn.Yield ? this.rootThread : this
        const callerL = caller.address
        if (caller !== this) {
            caller.ensureStack(LUA_MINSTACK)
            module.lua_xmove(L, callerL, 1)
        }
        let str: string | undefined
        const status = this.underOwnLimits(caller, () =>
            caller.protectedCall(() => void (str = module.luaL_tolstring(callerL, 1, null)), 1),
        )
        if (status === LuaReturn.Ok) {
            return str!
        }
        // Not converted in turn: an error value can have a __tostring that raises as well.
        caller.pop()
        return `${module.lua_typename(L, module.lua_type(L, index))}: 0x${module.lua_topointer(L, index).toString(16)}`
    }

    /**
     * Runs script code on another `thread` under this run's limits, for when this coroutine is
     * dead but its error still needs converting.
     */
    private underOwnLimits(thread: Thread, body: () => LuaReturn): LuaReturn {
        if (thread === this || this.active === NO_LIMITS) {
            return body()
        }
        const module = this.module
        const previousRun = module.activeRun
        module.activeRun = this
        module.lua_sethook(thread.address, this.limitHookPointer(), LuaEventMasks.Count, this.hookCount)
        try {
            return body()
        } finally {
            module.activeRun = previousRun
            thread.applyHook()
        }
    }

    /**
     * For binary strings (`string.dump`, `string.pack`, ...) that would not survive a JS string;
     * pair with {@link pushStringBytes}.
     * @returns the bytes, or undefined if the value is neither a string nor a number.
     */
    public getStringBytes(index: number): Uint8Array | undefined {
        return this.module.lua_tobytes(this.address, index)
    }

    public pushStringBytes(bytes: Uint8Array): void {
        this.module.lua_pushbytes(this.address, bytes)
    }

    public dumpStack(log = console.log): void {
        const top = this.getTop()

        for (let i = 1; i <= top; i++) {
            const type = this.module.lua_type(this.address, i)
            const typename = this.module.lua_typename(this.address, type)
            const pointer = this.getPointer(i)
            const name = this.indexToString(i)
            let value: unknown
            try {
                value = this.getValue(i, type)
            } catch (err) {
                // A debugging aid should survive one unrepresentable slot.
                value = `<${(err as Error).message}>`
            }

            log(i, typename, pointer, name, value)
        }
    }

    public assertOk(result: LuaReturn): void {
        if (result !== LuaReturn.Ok && result !== LuaReturn.Yield) {
            this.fail(result)
        }
    }

    /**
     * Without `captured` the traceback is read off this thread, where a dead coroutine keeps its
     * frames; `lua_pcall` has unwound them, so {@link pcall} passes what its handler saw instead.
     */
    private fail(result: LuaReturn, captured?: { traceback: string | undefined; raisedByJs: boolean }): never {
        const { module, address: L } = this
        // Cleared whatever this error is, so it never outlives the raise that set it.
        const rethrown = this.rethrown?.deref()
        this.rethrown = undefined

        const stackTop = this.getTop()

        const interrupt = this.takePendingInterrupt(stackTop)
        if (interrupt) {
            throw interrupt
        }

        // Reading the error, its message and the traceback all push. With no room left on a dead
        // coroutine's stack, report what can be read in place.
        if (!module.lua_checkstack(L, LUA_MINSTACK)) {
            const message = stackTop > 0 && module.lua_type(L, -1) === LuaType.String ? module.lua_tolstring(L, -1, null) : undefined
            throw new LuaError(result, message ?? `Lua Error(${LuaReturn[result]}/${result})`, { luaValue: message })
        }
        // An interrupt the script caught earlier is not this error; one raised by a __tostring below is.
        this.pendingInterrupt = undefined

        let luaMessage = `Lua Error(${LuaReturn[result]}/${result})`
        let luaValue: unknown
        let keep = false
        let raisedTable = false

        if (stackTop > 0) {
            if (result === LuaReturn.ErrorMem) {
                luaMessage = module.lua_tolstring(L, -1, null)
            } else {
                const type = module.lua_type(L, -1)
                raisedTable = type === LuaType.Table
                try {
                    luaValue = this.getValue(-1, type)
                    keep = this.changedByReading(type, luaValue)
                } catch {
                    // An unrepresentable error value must not replace the error being reported.
                    luaValue = undefined
                    keep = true
                }

                luaMessage = this.indexToString(-1)
                const interrupted = this.pendingInterrupt
                if (interrupted !== undefined) {
                    this.pendingInterrupt = undefined
                    throw interrupted
                }
            }
        }

        // An interrupt a JS function threw itself, marshalled back by reference: rethrown unwrapped,
        // like the hook's.
        if (luaValue instanceof LuaInterruptError) {
            throw luaValue
        }

        let traceback = captured?.traceback
        let reference: number | undefined
        if (result !== LuaReturn.ErrorMem) {
            try {
                if (captured === undefined) {
                    // Level 0: a runtime error has no `error` frame above the code that failed.
                    module.luaL_traceback(L, L, null, 0)
                    const text = module.lua_tolstring(L, -1, null)
                    if (text.trim() !== TRACEBACK_HEADER) {
                        traceback = text
                    }
                    this.pop(1)
                }
                // A nested call's frames survive only in the traceback of the LuaError it raised.
                // When this is that error, re-raised by a JS function, continue from its traceback.
                if (
                    rethrown?.traceback !== undefined &&
                    stackTop > 0 &&
                    (captured === undefined
                        ? module.lua_status(L) > LuaReturn.Yield && module.isJsFunctionAt(L, 0)
                        : captured.raisedByJs) &&
                    this.isRaisedValue(rethrown)
                ) {
                    traceback = traceback === undefined ? rethrown.traceback : rethrown.traceback + traceback.slice(TRACEBACK_HEADER.length)
                }
                if (keep) {
                    module.lua_pushvalue(L, -1)
                    reference = module.luaL_ref(L, LUA_REGISTRYINDEX)
                }
            } catch (err) {
                if (isEmscriptenUnwind(err)) {
                    throw err
                }
                this.warn('Failed to generate stack trace', err)
            }
        }

        const error = new LuaError(result, luaMessage, { traceback, luaValue })
        if (reference !== undefined) {
            this.marshaller.errors.keepRaised(error, reference, raisedTable)
        }
        throw error
    }

    /**
     * Whether pushing `value` back would give a different value, so a re-raised error must come
     * from the registry: a table loses its metatable, a coroutine is not kept alive, non-UTF-8
     * bytes are lost, a number may flip between float and integer.
     */
    private changedByReading(type: LuaType, value: unknown): boolean {
        switch (type) {
            case LuaType.Table:
            case LuaType.Thread:
                return true
            case LuaType.String:
                // What decoding puts in place of each byte that is not UTF-8.
                return (value as string).includes('\uFFFD')
            case LuaType.Number:
                return (this.module.lua_isinteger(this.address, -1) !== 0) !== Number.isSafeInteger(value)
            default:
                return false
        }
    }

    private isRaisedValue(error: LuaError): boolean {
        const { module, address: L } = this
        this.pushValue(error)
        const same = module.lua_rawequal(L, -1, -2) !== 0
        this.pop()
        return same
    }

    /**
     * Claimed only when the error on top is the token: a script that pcalled the interrupt away
     * leaves the slot set, and the error that did surface must be reported as itself.
     */
    private takePendingInterrupt(stackTop: number): LuaInterruptError | undefined {
        if (this.pendingInterrupt === undefined || stackTop === 0) {
            return undefined
        }
        // The token is a heap address the module never hands to Lua, so nothing else can be at it.
        if (this.getPointer(-1) !== this.module.interruptToken) {
            return undefined
        }

        const interrupt = this.pendingInterrupt
        this.pendingInterrupt = undefined
        return interrupt
    }

    /**
     * Installs the limits of a run about to start: the state's, overridden field by field by
     * `options` (`Infinity` lifts one). Returns a function that restores the previous limits.
     *
     * A `nested` run (a synchronous call back into Lua from JS that Lua called) stays within the
     * enclosing run's deadline, instruction budget and signal. Instructions are counted a hook
     * period at a time, so a nested run shorter than one period is not charged.
     */
    public enterRun(options: LuaLimits | undefined, nested: boolean): () => void {
        const outer = nested ? this.module.activeRun : undefined
        const limits = this.resolveLimits(options, outer)
        const previous = this.active
        if (limits === undefined && previous === NO_LIMITS) {
            return NO_RESTORE
        }

        const previousUsed = this.instructionsUsed
        this.active = limits ?? NO_LIMITS
        this.instructionsUsed = 0
        this.applyHook()

        return () => {
            const used = this.instructionsUsed
            this.active = previous
            this.instructionsUsed = previousUsed
            // Charged to the outer run, or calling back and forth would bypass its budget.
            if (outer !== undefined) {
                outer.instructionsUsed += used
            }
            this.applyHook()
        }
    }

    private resolveLimits(options: LuaLimits | undefined, outer: Thread | undefined): ActiveLimits | undefined {
        const defaults = this.rootThread.defaultLimits
        const timeout = options?.timeout ?? defaults.timeout
        let maxInstructions = options?.maxInstructions ?? defaults.maxInstructions
        let signal = options?.signal ?? defaults.signal
        let deadline = timeout === undefined || timeout === Infinity ? undefined : Date.now() + timeout
        if (maxInstructions === Infinity) {
            maxInstructions = undefined
        }

        if (outer !== undefined && outer.active !== NO_LIMITS) {
            const enclosing = outer.active
            if (enclosing.deadline !== undefined && (deadline === undefined || enclosing.deadline < deadline)) {
                deadline = enclosing.deadline
            }
            if (enclosing.maxInstructions !== undefined) {
                const remaining = Math.max(0, enclosing.maxInstructions - outer.instructionsUsed)
                if (maxInstructions === undefined || remaining < maxInstructions) {
                    maxInstructions = remaining
                }
            }
            signal ??= enclosing.signal
        }

        if (deadline === undefined && maxInstructions === undefined && signal === undefined) {
            return undefined
        }
        return { deadline, maxInstructions, signal }
    }

    private applyHook(): void {
        // Reached from enterRun's restore in a finally after the state closed mid-run: throwing
        // would replace the error already on its way out.
        if (this.isClosed()) {
            return
        }

        const { deadline, maxInstructions, signal } = this.active
        if (deadline === undefined && maxInstructions === undefined && signal === undefined) {
            this.module.lua_sethook(this.address, null, 0, 0)
            return
        }

        // A budget smaller than the default period would only ever be noticed late.
        this.hookCount =
            maxInstructions !== undefined ? Math.max(1, Math.min(INSTRUCTION_HOOK_COUNT, maxInstructions)) : INSTRUCTION_HOOK_COUNT

        this.module.lua_sethook(this.address, this.limitHookPointer(), LuaEventMasks.Count, this.hookCount)
    }

    private limitHookPointer(): number {
        const module = this.module
        return module.sharedFunction(
            'limit_hook',
            () =>
                (hookL: LuaAddress): void => {
                    const run = module.activeRun ?? module.threadFor(hookL)
                    const error = run.checkHookLimits(hookL)
                    if (error) {
                        if (hookL === run.address) {
                            run.hookLost = true
                        }
                        // A reached limit stays reached; once a script has caught it, fire every instruction.
                        const limits = run.active
                        if (limits.interrupted) {
                            const pointer = run.limitHookPointer()
                            run.hookCount = 1
                            module.lua_sethook(hookL, pointer, LuaEventMasks.Count, 1)
                            if (hookL !== run.address) {
                                module.lua_sethook(run.address, pointer, LuaEventMasks.Count, 1)
                            }
                        }
                        limits.interrupted = true
                        run.interruptWith(error, hookL)
                    }
                },
            'vii',
        )
    }

    private checkHookLimits(hookL: LuaAddress): LuaInterruptError | undefined {
        const { maxInstructions } = this.active
        if (maxInstructions !== undefined) {
            this.instructionsUsed += this.hookCount
            const remaining = maxInstructions - this.instructionsUsed
            if (remaining <= 0) {
                return new LuaInstructionLimitError(`thread exceeded its budget of ${maxInstructions} instructions`)
            }
            if (remaining < this.hookCount) {
                this.hookCount = remaining
                this.module.lua_sethook(hookL, this.limitHookPointer(), LuaEventMasks.Count, remaining)
            }
        }
        return this.limitReached()
    }

    private limitReached(): LuaInterruptError | undefined {
        return limitError(this.active.signal, this.active.deadline)
    }

    private assertLimits(): void {
        const error = this.limitReached()
        if (error) {
            throw error
        }
    }

    /** Skips the wasm call for indices that are already absolute. */
    private absIndex(index: number): number {
        return index > 0 ? index : this.module.lua_absindex(this.address, index)
    }
}
