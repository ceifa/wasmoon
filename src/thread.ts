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

/**
 * What the debug hook enforces while a run is on a thread: a run's {@link LuaLimits} once it has
 * started, with the timeout turned into the moment it runs out.
 */
export interface ActiveLimits {
    /** Absolute timestamp, as returned by `Date.now()`. */
    deadline?: number | undefined
    maxInstructions?: number | undefined
    signal?: AbortSignal | undefined
    /**
     * Whether the hook has already interrupted the run. A script may catch the first interrupt
     * with a `pcall` and gets a hook period to wind down in; from the second one on the hook fires
     * on every instruction, so that no loop of `pcall`s keeps the run alive.
     */
    interrupted?: boolean
}

// When the debug count hook is set, call it every X instructions.
const INSTRUCTION_HOOK_COUNT = 1000

const LUA_INTEGER_BITS = 64

const TRACEBACK_HEADER = 'stack traceback:'

/** LUA_MINSTACK from lua.h: the free slots a C function starts with, and a new thread a little over. */
const LUA_MINSTACK = 20
/**
 * How many values are pushed without asking for the room first, which leaves the rest of
 * {@link LUA_MINSTACK} for what pushing one of them puts on the stack on the way.
 */
const UNCHECKED_PUSHES = 8

const NO_RESTORE = (): void => undefined
/**
 * The limits of a thread no run is on, shared because a JS callback made from a coroutine gets a
 * thread wrapper of its own each time. Frozen, so a write to it fails loudly.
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
    /**
     * The state this thread belongs to, or itself when it is the state. Resolved once here rather
     * than walked on demand: it is what {@link isClosed} and the shared slots below consult, and
     * those sit in front of the entry points the interop benchmarks measure.
     */
    protected readonly rootThread: Thread
    /**
     * The limits a run starts under unless its own options say otherwise, as `state.limits`. Held
     * by the state and read from there, so it means nothing on any other thread.
     */
    protected defaultLimits: LuaLimits = NO_DEFAULT_LIMITS
    private closed = false
    private running = false
    private rejectRun: (() => void) | undefined
    private hookCount = INSTRUCTION_HOOK_COUNT
    /** The limits of the run this thread is on. Installed when it starts, removed when it ends. */
    private active: ActiveLimits = NO_LIMITS
    private instructionsUsed = 0
    /**
     * The error the debug hook unwound the current run with. See {@link LuaModule.interruptToken}
     * for why it is held here rather than pushed into Lua. The hook can fire on a Lua-created
     * coroutine, so it writes to the active driver, which also owns its limits and lifecycle.
     */
    private pendingInterrupt: LuaInterruptError | undefined
    /**
     * Whether Lua has stopped calling the debug hook on this thread. It disables the hook while
     * one runs and enables it again once that returns, which a hook that raises never does: a
     * `pcall` on the way out restores the flag, and without one the thread dies with its hook off.
     * Resetting such a thread brings it back to life without a hook that works, so it must not be
     * run again under a limit.
     */
    public hookLost = false
    /**
     * The {@link LuaError} a JS function last raised again in the run this thread drives, as the
     * value it was raised with. The run that error ends continues its traceback: see {@link raise}.
     * Kept by the run rather than by the module, where two runs taking turns would find each
     * other's, and held weakly, since a script that catches the error leaves nothing to take it
     * from here and the error holds on to what it was raised with.
     */
    private rethrown: WeakRef<LuaError> | undefined
    private closeListeners: Set<() => void> | undefined

    /** The limits of the run this thread is driving, as an `:await()` reads them when it parks. */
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
        // The new thread is left on this one's stack, which the callers that keep theirs there
        // (the threads of nested calls, most of all) would otherwise run off the end of.
        this.ensureStack(1)
        const address = this.module.lua_newthread(this.address)
        if (!address) {
            throw new Error('lua_newthread returned a null pointer')
        }
        return new Thread(this.module, this.marshaller, address, this.rootThread)
    }

    /**
     * A new thread anchored in the registry instead of left on this thread's stack. The reference
     * is what keeps it alive: `luaL_unref` it to let the thread go, or keep it forever for a
     * thread meant to live as long as the state.
     */
    public newAnchoredThread(): { thread: Thread; reference: number } {
        const thread = this.newThread()
        // Taken on this thread's stack, where newThread left the new one.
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
        // Lua copies the chunk while loading, so the shared buffer can be handed straight to it
        // rather than encoded into an allocation of its own.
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
     * Raises a limit error in the coroutine running at `L`: the debug hook's way of stopping a run,
     * and the await hook's for one parked past its deadline or on an aborted signal. The token is
     * what {@link assertOk} recognises the error by.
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
            // Resumed from the coroutine it is made inside of, which is what counts the two as
            // nested: Lua, to JS, to Lua... ends in Lua's own "C stack overflow" at the depth Lua
            // allows C calls to nest, rather than wherever the JS stack happens to run out.
            result = module.lua_resume(this.address, this.nestedIn(calling, previousRun), argCount, dataPointer)
        } finally {
            module.activeRun = previousRun
            module.stackCanSuspend = previousCanSuspend
            module.callingL = calling
        }
        if (result <= LuaReturn.Yield) {
            // Alive, so whatever interrupt the hook raised was caught by a pcall on the way.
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
     * Runs the function and arguments on this thread's stack to completion, as a run that an
     * `:await()` can suspend. Under the state's limits, with `options` over them.
     *
     * A run that fails leaves the thread as the error found it, to-be-closed variables pending,
     * until {@link resetThread} closes them and reports the error the thread stopped with.
     */
    public run(argCount = 0, options?: LuaRunOptions): Promise<MultiReturn> {
        return this.runToEnd(argCount, options, false)
    }

    /**
     * {@link run} for a thread its owner drops when the run fails, as the state does with the ones
     * it runs chunks and async calls on: nothing is left to look at such a thread, so what the
     * error left pending is closed here, while the limits of the run still hold for it.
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
            // Ahead of the restore below, so that the limits still hold for what this runs.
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
     * Closes the to-be-closed variables a failed run left pending. A `lua_pcall` does this as it
     * unwinds, but an error leaves a coroutine's stack as it was, for the traceback to be read off
     * it, and nothing closes those variables until the coroutine itself is closed.
     */
    private closePending(): void {
        if (!this.isClosed()) {
            // An error in a __close handler has nowhere to go: the run already failed with its own.
            this.closeThread()
        }
    }

    /**
     * `lua_closethread`, which runs the `__close` handlers of whatever the thread still has
     * pending. Those are the script's code, run from here with JS frames under them: a run of
     * this thread's own, which no `:await()` can suspend.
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
     * The coroutine a resume of this one is nested in, for Lua to go on counting C calls from: the
     * one whose call into JS this is made under, or failing that the run that was active, which is
     * as far as a path into JS that does not say who called can be traced.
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
     * Drives the coroutine to completion. An `:await()` suspends the wasm stack inside the resume
     * and continues there once its promise settles, so the only thing that brings control back here
     * before the end is a host yield.
     */
    private async drive(argCount: number, options?: LuaRunOptions): Promise<MultiReturn> {
        const module = this.module
        // A slot of its own rather than the shared scratch one: a resume that suspended reports its
        // count long after it was entered, by when other runs have been through the shared slot.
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
                    // From the coroutine this one is started inside of, if any: see `resume`.
                    pending = module.suspendableResume(this.address, this.nestedIn(calling, previousRun), nextArgs, nresPointer)
                } finally {
                    // Restore the caller immediately, not when this suspended run eventually settles:
                    // a call made while it is parked then reuses the C stack rather than growing past it.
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
     * Handles a host yield -- a top level `coroutine.yield`, which is never an await -- and returns
     * how many values the resume passes back. With a handler those are whatever `onYield` answers
     * with; without one the yield is a request for the event loop to take a turn.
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
     * Pushes what a JS function returned onto the stack as Lua results and returns how many: one
     * per element for a {@link MultiReturn}, else the single value. To JS every call has a value,
     * so `undefined` is one nil rather than nothing, and `type(map:get(key))` has something to ask
     * about.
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
     * Makes room for `count` more values on the stack. Lua checks nothing on a push: a C function
     * starts with {@link LUA_MINSTACK} free slots, and whatever is pushed past the end of the stack
     * is written over the memory that follows it.
     */
    public ensureStack(count: number): void {
        if (!this.module.lua_checkstack(this.address, count)) {
            throw new RangeError(`the Lua stack cannot grow by ${count} more values`)
        }
    }

    /**
     * {@link ensureStack} for the arguments of a call about to be pushed, and for what pushing each
     * of them needs on top. Free for the few arguments nearly every call has.
     */
    public ensureArgumentStack(count: number): void {
        if (count > UNCHECKED_PUSHES) {
            this.ensureStack(count + LUA_MINSTACK)
        }
    }

    /**
     * Raises `error`, what a JS function threw or a promise was rejected with, in this coroutine,
     * which is the one running. A {@link LuaError} goes back as the value it was raised with, and
     * is remembered for the run it ends to continue its traceback from: see {@link assertOk}.
     */
    public raise(error: unknown): number {
        const module = this.module
        this.pushRaised(error)
        ;(module.activeRun ?? this).rethrown = error instanceof LuaError ? new WeakRef(error) : undefined
        return module.lua_error(this.address)
    }

    /**
     * Pushes `error` as the value to raise. Only here is a {@link LuaError} what it was raised
     * with: handed to Lua any other way, as an argument or a field, it is the error object.
     */
    private pushRaised(error: unknown): void {
        if (!(error instanceof LuaError) || !this.marshaller.errors.pushRaised(this, error)) {
            this.pushValue(error)
        }
    }

    /**
     * The synchronous counterpart of {@link run}, which nothing can suspend. Started from inside
     * another run it stays within that one's limits too.
     */
    public runSync(argCount = 0, options?: LuaRunOptions): MultiReturn {
        this.assertNotClosed()
        const restore = this.enterRun(options, true)
        try {
            const base = this.getTop() - argCount - 1 // The 1 is for the function to run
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
            // The results have been read, and an error leaves its value behind: either way nothing
            // of this call stays on the stack. A function that closed the state left none to rewind.
            if (!this.isClosed()) {
                this.setTop(base)
            }
        }
    }

    /**
     * Pushes the global `name` and returns its type. A metatable on the globals table is script
     * code, and what its `__index` raises is thrown here as the error it is.
     */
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
     * Runs `body` inside a `lua_pcall`, for the Lua API calls that can raise where nothing would
     * catch it: running out of memory under a cap, most of all. What Lua raises in there is thrown
     * as a {@link LuaError}, and what `body` throws itself is thrown as it is.
     */
    protected callProtected(body: () => void): void {
        const status = this.protectedCall(body, 0)
        if (status !== LuaReturn.Ok) {
            this.throwPushedError(status)
        }
    }

    /**
     * What {@link callProtected} is made of, returning the status with the error value left on top
     * for the caller. `body` runs as a C function does, on a stack of its own: the top `argCount`
     * values of this one are popped and are all it sees, at indices 1 and up.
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
                // Kept from crossing the Lua frames in between, which only Lua's own errors unwind.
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
        // What `body` reaches of the script's code (a __tostring, a finalizer) has this JS frame
        // under it, so it cannot suspend whatever the caller could.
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

    /** Throws the error a protected call left on top of the stack, and takes it off. */
    protected throwPushedError(status: LuaReturn): never {
        try {
            this.assertOk(status)
        } finally {
            this.pop()
        }
        throw new LuaError(status, `Lua Error(${LuaReturn[status]}/${status})`)
    }

    /** A synchronous call, which nothing can suspend: an `:await()` reached through it is an error. */
    private pcall(argCount: number): void {
        const { module, address: L } = this
        this.pendingInterrupt = undefined
        // A message handler under the function, which is what keeps the traceback: by the time
        // the call returns its frames are unwound. Left out when the stack has no room for it.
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
            // The results, or the error value, are left as a call without a handler leaves them. A
            // state the call closed is still there to read them from: it is freed once the JS
            // stack has unwound.
            this.remove(handler)
        }
        if (status !== LuaReturn.Ok) {
            this.fail(status, { traceback, raisedByJs })
        }
    }

    /**
     * The message handler of {@link pcall}: a C function made of JS, which only an error reaches.
     * It hands what it saw to the call it is the handler of, through the module, and returns the
     * error value as it was raised.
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
                    // Protected, since building the traceback can fail for lack of memory, and an
                    // error in a message handler would take the place of the one being handled.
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
     * Pushes a JS value onto the stack as one Lua value. A primitive has one way to cross; anything
     * else crosses the way the state's {@link Marshaller} decides, which is where the order of
     * `copy`, `proxy`, `opaque`, defined types and classes is spelled out.
     */
    public pushValue(value: unknown, cache?: LuaPushCache): void {
        switch (typeof value) {
            case 'undefined':
                this.module.lua_pushnil(this.address)
                break
            case 'number':
                // Only integers JS can represent exactly become Lua integers. Values like 1e300
                // are integral but far outside int64, and would wrap silently if pushed as one.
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
                    // Two states share nothing a value could be moved through.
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

    /**
     * Gives the Lua table at `index` a metatable, copied into a table of its own unless it is
     * wrapped to cross some other way.
     */
    public setMetatable(index: number, metatable: object): void {
        index = this.absIndex(index)

        // Lua has one metatable for all functions, all strings and so on: setting it through one
        // value would change every other, so only what owns its metatable can be given one.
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

    /** The name of the metatable of the value at `index`: its `__name`, or undefined without one. */
    public getMetatableName(index: number): string | undefined {
        if (!this.module.lua_getmetatable(this.address, index)) {
            return undefined
        }

        // One this state created is known by its address, with no string crossing the boundary.
        let name = this.marshaller.owners.get(this.module.lua_topointer(this.address, -1))?.name
        if (name !== undefined) {
            this.pop(1)
            return name
        }

        // Anything else reads __name off the metatable that is still on the stack.
        if (this.module.lua_getfield(this.address, -1, '__name') === LuaType.String) {
            name = this.module.lua_tolstring(this.address, -1, null)
        }
        this.pop(2)
        return name
    }

    public getValue(index: number, inputType?: LuaType, cache?: LuaGetCache): any {
        const type: LuaType = inputType ?? this.module.lua_type(this.address, index)

        switch (type) {
            // A nil is what JS calls undefined: the argument that was not given, the result that
            // was not returned, the field that is not there. A JS null is the `null` sentinel when
            // the state injects it, and reads back as null from that.
            case LuaType.None:
            case LuaType.Nil:
                return undefined
            case LuaType.Number: {
                const value = this.module.lua_tonumberx(this.address, index, null)
                // Only an integer outside the safe range can differ from its double value, so both
                // safe integers and ordinary floats stay on a single wasm call.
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
     * Diagnostics the library would otherwise have written straight to the console. Resolved on
     * every call rather than snapshotted, so clearing a state's handler falls back to the
     * runtime's rather than straight to the console.
     */
    public warn(message: string, cause?: unknown): void {
        ;(this.rootThread.onWarn ?? this.module.onWarn ?? defaultWarnHandler)(message, cause)
    }

    /** For identity checks on values JS cannot represent. */
    public getPointer(index: number): LuaAddress {
        return this.module.lua_topointer(this.address, index)
    }

    public isClosed(): boolean {
        // A thread's parent is always the state, so this is the whole chain rather than one step of
        // it, and the guard in front of the benchmarked entry points is three field reads.
        return !this.address || this.closed || this.rootThread.closed
    }

    /**
     * Guards the calls that begin a Lua operation. `lua_close` frees the `lua_State` on the wasm
     * heap, so without this one made afterwards reads and writes memory that has been handed back
     * to the allocator: it might trap, might return a plausible value, or might corrupt whatever
     * now owns those bytes.
     *
     * The rule is one check per operation, none per stack value: the primitives `getTop`, `setTop`,
     * `pop`, `remove`, `pushValue`, `getValue` and the readers around them stay unguarded so an
     * extension pays nothing for them, and everything that puts them to work is guarded here. A new
     * method belongs on one side or the other of that line.
     */
    public assertNotClosed(): void {
        if (this.isClosed()) {
            throw new Error('the Lua state is closed')
        }
    }

    /**
     * The value at `index` as `tostring` prints it. A `__tostring` that raises does not get to:
     * the value then reads as it would without one.
     */
    public indexToString(index: number): string {
        const { module, address: L } = this
        // Only a __tostring is the script's code. Without one the conversion calls nothing.
        if (module.luaL_getmetafield(L, index, '__tostring') === LuaType.Nil) {
            const str = module.luaL_tolstring(L, index, null)
            // Pops the string the conversion pushed
            this.pop()
            return str
        }
        // The metamethod itself is of no use here, only the value it is on, as the one argument.
        this.pop()
        module.lua_pushvalue(L, index)
        // A coroutine that died cannot make calls, and its error value is what this is most often
        // asked about: that one is converted on the state's own thread, which always can.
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
     * Runs `body`, which calls the script's code on `thread`, as part of the run this thread
     * drives: counted against its limits and stopped by them. For what a run that ended in an
     * error still has to call somewhere else, its own coroutine being dead.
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
     * Values holding binary data (`string.dump`, `string.pack`, ciphertext, ...) cannot survive a
     * round trip through a JS string, so use this and {@link pushStringBytes} for those instead
     * of getValue/pushValue.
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
     * Throws the error a failed call or resume left on top of the stack, as a {@link LuaError}
     * unless it is an interrupt. Without `captured` the traceback is read off this thread, which
     * is where a coroutine that died keeps the frames it died in; a `lua_pcall` has unwound them
     * by the time it returns, so {@link pcall} hands over what its message handler saw instead.
     */
    private fail(result: LuaReturn, captured?: { traceback: string | undefined; raisedByJs: boolean }): never {
        const { module, address: L } = this
        // Taken whatever this error turns out to be, so that it never outlives the raise that set it.
        const rethrown = this.rethrown?.deref()
        this.rethrown = undefined

        const stackTop = this.getTop()

        const interrupt = this.takePendingInterrupt(stackTop)
        if (interrupt) {
            throw interrupt
        }

        // A coroutine that died has its stack exactly as full as the error left it, and reading
        // the error, its message and the traceback all push. With no room to grow into, the error
        // is reported by what can be read of it in place.
        if (!module.lua_checkstack(L, LUA_MINSTACK)) {
            const message = stackTop > 0 && module.lua_type(L, -1) === LuaType.String ? module.lua_tolstring(L, -1, null) : undefined
            throw new LuaError(result, message ?? `Lua Error(${LuaReturn[result]}/${result})`, { luaValue: message })
        }
        // An interrupt the script caught earlier is not this error. One raised from here on, by
        // a __tostring that runs into the limits of the run, is.
        this.pendingInterrupt = undefined

        // This is the default message if there's nothing on the stack.
        let luaMessage = `Lua Error(${LuaReturn[result]}/${result})`
        let luaValue: unknown
        // Whether the value is one only the registry can give back as itself: see below.
        let keep = false
        let raisedTable = false

        if (stackTop > 0) {
            if (result === LuaReturn.ErrorMem) {
                // If there's no memory just do a normal to string.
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

                // Calls __tostring if it exists and pushes onto the stack.
                luaMessage = this.indexToString(-1)
                const interrupted = this.pendingInterrupt
                if (interrupted !== undefined) {
                    this.pendingInterrupt = undefined
                    throw interrupted
                }
            }
        }

        // Not the hook's interrupts, which takePendingInterrupt above has already claimed: this is a
        // JS function that threw one itself, marshalled back by reference through the extension that
        // pushed it. Reported as thrown rather than wrapped, the same as one the hook raised.
        if (luaValue instanceof LuaInterruptError) {
            throw luaValue
        }

        let traceback = captured?.traceback
        let reference: number | undefined
        if (result !== LuaReturn.ErrorMem) {
            try {
                if (captured === undefined) {
                    // From level 0, the frame the error was raised in: a runtime error has no
                    // `error` function above the code that failed, the way a call to it does.
                    module.luaL_traceback(L, L, null, 0)
                    const text = module.lua_tolstring(L, -1, null)
                    if (text.trim() !== TRACEBACK_HEADER) {
                        traceback = text
                    }
                    this.pop(1) // pop stack trace.
                }
                // The frames of a nested call are on the thread it ran on, and all that is left of
                // them once its error came back into Lua is the traceback of the LuaError it
                // travelled in. So when this is that same error, still on its way out of the JS
                // function that raised it again, its traceback goes on from where that one ends.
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
     * Whether the value on top of the stack, of `type` and read into JS as `value`, would be another
     * value pushed back: the ones an error raised again has to take from the registry to be the
     * same. A table comes back as a copy without its metatable, a coroutine is an address that
     * nothing keeps alive, a string that is not UTF-8 has lost its bytes, and a number can have
     * changed between float and integer.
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

    /** Whether the value on top of the stack is the one `error` goes back into Lua as. */
    private isRaisedValue(error: LuaError): boolean {
        const { module, address: L } = this
        this.pushRaised(error)
        const same = module.lua_rawequal(L, -1, -2) !== 0
        this.pop()
        return same
    }

    /**
     * The interrupt the hook unwound the run with, claimed only when the error being reported is
     * the token it pushed. A script that pcalled the interrupt away leaves the slot set with the
     * token nowhere on the stack, so whatever error did surface is still reported as itself.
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
     * Puts this thread under the limits of a run that is about to start on it: the state's, with
     * `options` over them field by field, where `Infinity` lifts one the state set. Returns what
     * ends the run, which puts back whatever the thread was under before.
     *
     * A `nested` run is one started while another is on the JS stack -- a synchronous call back
     * into Lua from a function Lua called -- and it runs inside that one: it cannot outlast its
     * deadline, spends from its instruction budget, and is aborted by its signal. A run that goes
     * on after its caller returns, as every asynchronous one does, is on its own.
     *
     * The budget is shared to the hook's granularity and no finer: instructions are counted a
     * hook period at a time, so a nested run shorter than one period ends before any of it is
     * counted. The deadline has no such gap.
     */
    public enterRun(options: LuaLimits | undefined, nested: boolean): () => void {
        const outer = nested ? this.module.activeRun : undefined
        const limits = this.resolveLimits(options, outer)
        const previous = this.active
        // Nothing to install and nothing installed, which is every run of a state without limits.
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
            // What the nested run executed counts against the run it was made from, or calling
            // back and forth would be a way around the budget.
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
        // The restore that `enterRun` hands back runs in a finally, so it reaches here after
        // a state closed midway through its own run. Returning rather than throwing, because that
        // finally must not replace whatever error is already on its way out.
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
                        // A limit that was reached stays reached, so this comes back for as long as
                        // the script catches it. The second time around it stops waiting a period.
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

    /**
     * `lua_absindex` is the identity for an index that is already absolute, so the common case
     * skips the call into wasm.
     */
    private absIndex(index: number): number {
        return index > 0 ? index : this.module.lua_absindex(this.address, index)
    }
}
