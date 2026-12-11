import { BoundMethod, LuaMarshalled, type LuaRawFunction, raw } from '../marshal.js'
import type LuaState from '../state.js'
import type Thread from '../thread.js'
import TypeExtension from '../type-extension.js'
import { LUA_REGISTRYINDEX, LuaReturn, type LuaAddress, type LuaRunOptions, LuaType } from '../types.js'
import { isEmscriptenUnwind } from '../utils.js'
import { reportIfUnobserved, SUSPEND } from '../async.js'

export type FunctionType = (...args: any[]) => Promise<any> | any

/** Carries the registry reference of its Lua function under the state's `luaFunction` symbol. */
type LuaFunction = FunctionType & Record<symbol, number | undefined>

export interface FunctionCallOptions {
    onAsyncError?: ((error: unknown) => void) | undefined
}

/**
 * The wrapper `async(fn)` returns declares as many parameters as `fn`, so whatever counts them sees
 * `fn`'s arity: Express tells an error handler by its four.
 */
const asyncSource = (parameterCount: number): string => {
    const parameters = Array.from({ length: parameterCount }, (_, index) => `a${index + 1}, `).join('')
    return `local start = ...
return function(fn)
    return function(${parameters}...) return start(fn, ${parameters}...) end
end`
}
/** Past this the wrapper takes `...` alone: it and its call both have to fit in 255 registers. */
const MAX_ASYNC_PARAMETERS = 100

const UPVALUE_INDEX = LUA_REGISTRYINDEX - 1

/** Tells the C trampoline to suspend the stack on the promise an `:await()` stashed. */
const SUSPENDED = -1

class WrapperReference extends WeakRef<LuaFunction> {
    public constructor(
        wrapper: LuaFunction,
        public readonly func: number,
    ) {
        super(wrapper)
    }
}

export class FunctionTypeExtension extends TypeExtension<FunctionType> {
    /**
     * So reading a function twice gives the same wrapper: `emitter.off(name, listener)` and a `Set`
     * of callbacks go by identity. The wrapper's registry reference keeps its function alive, so
     * an address here cannot be reused by another function.
     */
    private readonly wrappers = new Map<LuaAddress, WrapperReference>()
    private readonly functionRegistry = new FinalizationRegistry((pointer: LuaAddress) => {
        const entry = this.wrappers.get(pointer)
        // An entry that is live again belongs to a wrapper made since, which released the
        // reference of the one this is about when it took its place.
        if (entry !== undefined && entry.deref() === undefined) {
            this.wrappers.delete(pointer)
            this.unref(entry.func)
        }
    })
    /**
     * A symbol of this state's own, so another state's function does not answer to it; a property
     * because a WeakMap entry was slower to create.
     */
    private readonly luaFunction = Symbol('wasmoon.luaFunction')

    private functionWrapper = 0
    private callbackContext: Thread | undefined
    /** Reused instead of a `lua_newthread` per call; created on first use. */
    private pooledCallThread: Thread | undefined
    private pooledCallReference = 0
    private pooledCallThreadInUse = false
    private readonly onAsyncError: ((error: unknown) => void) | undefined

    public constructor(state: LuaState, options: FunctionCallOptions = {}) {
        super(state, 'js_function')
        this.onAsyncError = options.onAsyncError
        this.deferMetatable(() => ({}))
    }

    public methodAt(L: LuaAddress, index: number): BoundMethod | undefined {
        const reference = this.jsFunctionAt(L, index)
        return reference instanceof BoundMethod ? reference : undefined
    }

    private jsFunctionAt(L: LuaAddress, index: number): unknown {
        const module = this.state.module
        if (!module.jsFunctionCFunction || module.lua_tocfunction(L, index) !== module.jsFunctionCFunction) {
            return undefined
        }
        module.lua_getupvalue(L, index, 1)
        // The debug library can put anything in a C function's upvalue.
        const reference = module.lua_type(L, -1) === LuaType.Userdata ? module.getReferenceBox(L, -1) : undefined
        module.lua_pop(L, 1)
        return reference
    }

    private unref(func: number): void {
        if (!this.state.isClosed()) {
            this.state.module.luaL_unref(this.state.address, LUA_REGISTRYINDEX, func)
        }
    }

    private getCallbackContext(): Thread {
        return (this.callbackContext ??= this.state.newAnchoredThread().thread)
    }

    private ensureFunctionWrapper(): number {
        if (this.functionWrapper) {
            return this.functionWrapper
        }
        const { module, address: L } = this.state
        this.functionWrapper = module.sharedFunction(
            'js_function',
            () => (calledL: LuaAddress) => {
                const calledThread = module.threadFor(calledL)
                // Only a push closes this over its upvalue, so luaL_checkudata is skipped on the common path.
                const reference = module.getReferenceBox(calledL, UPVALUE_INDEX)
                const argsQuantity = module.lua_gettop(calledL)

                // A JS frame is now on the wasm stack, so nothing reached through it can suspend: the
                // function calling back into Lua, or script code marshalling runs (finalizers,
                // metamethods). A raw function decides for itself, since `:await()` is one.
                const canSuspend = module.stackCanSuspend
                // Whatever it calls back into Lua is nested in this coroutine.
                const calling = module.callingL
                module.callingL = calledL
                try {
                    let result: unknown
                    if (typeof reference === 'function') {
                        module.stackCanSuspend = false
                        const args = new Array<unknown>(argsQuantity)
                        for (let i = 0; i < argsQuantity; i++) {
                            args[i] = calledThread.getValue(i + 1)
                        }
                        result = (reference as FunctionType)(...args)
                    } else if (reference instanceof BoundMethod) {
                        module.stackCanSuspend = false
                        const { self } = reference
                        const args = []
                        for (let i = 1; i <= argsQuantity; i++) {
                            const value = calledThread.getValue(i)
                            // Drops the receiver of a `:` call; the method is called on `self` either way.
                            if (i !== 1 || value !== self) {
                                args.push(value)
                            }
                        }
                        result = reference.target.apply(self, args)
                    } else if (reference instanceof LuaMarshalled && reference.as === 'raw') {
                        const count = (reference.target as LuaRawFunction)(calledThread, argsQuantity) as unknown
                        if (count === SUSPEND) {
                            return SUSPENDED
                        }
                        if (!Number.isInteger(count) || (count as number) < 0) {
                            throw new TypeError('a raw function has to return the number of values it pushed')
                        }
                        return count as number
                    } else {
                        // Raises the error the C API would have; the throw below is unreachable.
                        module.luaL_checkudata(calledL, UPVALUE_INDEX, this.name)
                        throw new Error('a js_function upvalue does not hold a function reference')
                    }

                    return calledThread.pushReturnValues(result)
                } catch (err) {
                    if (isEmscriptenUnwind(err)) {
                        throw err
                    }
                    return calledThread.raise(err)
                } finally {
                    module.stackCanSuspend = canSuspend
                    module.callingL = calling
                }
            },
            'ii',
        )
        if (!module.jsFunctionCFunction) {
            module.lua_pushnil(L)
            module.wasmoon_push_jsfunction(L, this.functionWrapper)
            module.jsFunctionCFunction = module.lua_tocfunction(L, -1)
            module.lua_pop(L, 1)
        }
        return this.functionWrapper
    }

    private acquireCallThread(): Thread {
        if (this.pooledCallThreadInUse) {
            // Left on the callback context's stack, which synchronous calls unwind in order.
            return this.getCallbackContext().newThread()
        }

        this.pooledCallThreadInUse = true
        if (!this.pooledCallThread) {
            const pooled = this.getCallbackContext().newAnchoredThread()
            this.pooledCallThread = pooled.thread
            this.pooledCallReference = pooled.reference
        }
        return this.pooledCallThread
    }

    /**
     * A failed call leaves to-be-closed variables pending; they are closed here, while the call's
     * limits still hold for their `__close` handlers.
     */
    private releaseCallThread(callThread: Thread, failed: boolean): void {
        if (this.state.isClosed()) {
            this.pooledCallThreadInUse = false
            return
        }
        if (failed) {
            callThread.closeThread()
        }
        if (callThread !== this.pooledCallThread) {
            callThread.close()
            this.callbackContext!.pop()
            return
        }

        if (failed && callThread.hookLost) {
            const retiredReference = this.pooledCallReference
            this.pooledCallThread = undefined
            this.pooledCallReference = 0
            this.pooledCallThreadInUse = false
            callThread.close()
            this.state.module.luaL_unref(this.callbackContext!.address, LUA_REGISTRYINDEX, retiredReference)
            return
        }
        callThread.setTop(0)
        this.pooledCallThreadInUse = false
    }

    public push(thread: Thread, referent: FunctionType | LuaMarshalled<FunctionType>): void {
        // A wrapper of this state's own Lua function pushes that function. Only the wrapper itself:
        // a Proxy around it or a function its properties were copied to answer to the symbol too.
        const func = (referent as LuaFunction)[this.luaFunction]
        if (func !== undefined) {
            const { module, address: L } = thread
            module.lua_rawgeti(L, LUA_REGISTRYINDEX, func)
            if (this.wrappers.get(module.lua_topointer(L, -1))?.deref() === referent) {
                return
            }
            thread.pop()
        }
        this.ensureFunctionWrapper()
        this.pushReference(thread, referent, this.wrapClosure)
    }

    private readonly wrapClosure = (L: LuaAddress): void => this.state.module.wasmoon_push_jsfunction(L, this.functionWrapper)

    public getValue(thread: Thread, index: number): FunctionType {
        const { module, address: L } = thread
        const pointer = module.lua_topointer(L, index)
        const entry = this.wrappers.get(pointer)
        const known = entry?.deref()
        if (known !== undefined) {
            return known
        }

        // A proxy method reads back as the unbound function, which JS can construct.
        const reference = this.jsFunctionAt(L, index)
        if (typeof reference === 'function') {
            return reference as FunctionType
        }
        if (reference instanceof BoundMethod) {
            return reference.target as FunctionType
        }

        if (entry !== undefined) {
            // The wrapper is gone but its finalizer has yet to run: release its reference here, and
            // the finalizer finds the entry taken.
            this.unref(entry.func)
        }
        module.lua_pushvalue(L, index)
        const func = module.luaL_ref(L, LUA_REGISTRYINDEX)
        // A value callable only through __call declares none.
        const parameterCount = module.lua_type(L, index) === LuaType.Function ? module.parameterCount(L, index) : 0

        const jsFunc = (...args: any[]): any => {
            this.assertCallable()

            // A call can leave its thread inconsistent, so each gets a fresh or reset one.
            const callThread = this.acquireCallThread()
            // A call is a run: under the state's limits, and inside those of the run that made it.
            const leaveRun = callThread.enterRun(undefined, true)
            let result: unknown
            try {
                // Not shared with async through a helper: the extra frame showed up in the interop benchmarks.
                const internalType = callThread.module.lua_rawgeti(callThread.address, LUA_REGISTRYINDEX, func)
                if (internalType !== LuaType.Function) {
                    this.assertHasCallMetamethod(callThread, internalType)
                }

                callThread.ensureArgumentStack(args.length)
                for (let i = 0; i < args.length; i++) {
                    callThread.pushValue(args[i])
                }

                // Resumed rather than pcalled: same cost, and a yield comes back as a status instead
                // of Lua's error about yielding outside a coroutine.
                const resumed = callThread.resume(args.length)
                if (resumed.result === LuaReturn.Yield) {
                    throw new Error('cannot yield in a Lua function called synchronously from JS, wrap it with state.async to let it')
                }
                callThread.assertOk(resumed.result)
                result = resumed.resultCount >= 1 ? callThread.getValue(1) : undefined
            } catch (err) {
                // The thread first, so what the error left to close runs under this run.
                this.releaseCallThread(callThread, true)
                leaveRun()
                throw err
            }
            leaveRun()
            this.releaseCallThread(callThread, false)
            return result
        }

        ;(jsFunc as LuaFunction)[this.luaFunction] = func
        if (parameterCount > 0) {
            // For APIs that count a callback's parameters, like Express.
            Object.defineProperty(jsFunc, 'length', { value: parameterCount, configurable: true })
        }
        this.wrappers.set(pointer, new WrapperReference(jsFunc as LuaFunction, func))
        this.functionRegistry.register(jsFunc, pointer)

        return jsFunc
    }

    public isLuaFunction(value: unknown): value is FunctionType {
        return typeof value === 'function' && (value as LuaFunction)[this.luaFunction] !== undefined
    }

    public async(jsFunc: FunctionType, options?: LuaRunOptions): (...args: unknown[]) => Promise<unknown> {
        if (!this.isLuaFunction(jsFunc)) {
            throw new TypeError('async expects a Lua function obtained from this state')
        }
        const run = (...args: unknown[]): Promise<unknown> =>
            this.runCall((thread) => {
                // Read on every call, not captured: holding `jsFunc` is what keeps its reference alive.
                const func = (jsFunc as LuaFunction)[this.luaFunction]!
                const internalType = thread.module.lua_rawgeti(thread.address, LUA_REGISTRYINDEX, func)
                if (internalType !== LuaType.Function) {
                    this.assertHasCallMetamethod(thread, internalType)
                }
                thread.ensureArgumentStack(args.length)
                for (const arg of args) {
                    thread.pushValue(arg)
                }
                return args.length
            }, options)
        if (jsFunc.length > 0) {
            Object.defineProperty(run, 'length', { value: jsFunc.length, configurable: true })
        }
        return run
    }

    /**
     * `async(fn)` returns a Lua closure over `fn` rather than a JS function holding it, so nothing
     * has to be collected across the two heaps, and the arguments move between Lua stacks without
     * becoming JS values.
     */
    public injectAsync(): void {
        const { state } = this
        const module = state.module
        const { onAsyncError } = this
        // Called with the function and then its arguments, which are still on the caller's stack.
        const start = raw((caller, valueCount) => {
            const run = this.runCall((thread) => {
                thread.ensureArgumentStack(valueCount)
                module.lua_xmove(caller.address, thread.address, valueCount)
                return valueCount - 1
            })
            caller.pushValue(onAsyncError ? reportIfUnobserved(run, onAsyncError) : run)
            return 1
        })
        // Compiled on first use, since up front it cost a quarter of creating a state. One per parameter count.
        const wraps = new Map<number, number>()

        state.set(
            'async',
            raw((thread) => {
                const L = thread.address
                const type = module.lua_type(L, 1)
                if (type !== LuaType.Function) {
                    throw new TypeError(`async expects a function, got ${module.lua_typename(L, type)}`)
                }
                const declared = module.parameterCount(L, 1)
                const parameterCount = declared <= MAX_ASYNC_PARAMETERS ? declared : 0
                let wrap = wraps.get(parameterCount)
                if (wrap === undefined) {
                    thread.loadString(asyncSource(parameterCount), { name: '=async' })
                    thread.pushValue(start)
                    module.lua_callk(L, 1, 1, 0, null)
                    wrap = module.luaL_ref(L, LUA_REGISTRYINDEX)
                    wraps.set(parameterCount, wrap)
                }
                module.lua_rawgeti(L, LUA_REGISTRYINDEX, wrap)
                module.lua_pushvalue(L, 1)
                module.lua_callk(L, 1, 1, 0, null)
                return 1
            }),
        )
    }

    /** `prepare` pushes a function and its arguments on a new thread and returns the argument count. */
    private runCall(prepare: (thread: Thread) => number, options?: LuaRunOptions): Promise<unknown> {
        if (this.state.isClosed()) {
            return Promise.reject(new Error('cannot call a Lua function after its state has been closed'))
        }
        return this.state.runAnchored(prepare, options)
    }

    private assertCallable(): void {
        if (this.state.isClosed()) {
            throw new Error('cannot call a Lua function after its state has been closed')
        }
    }

    private assertHasCallMetamethod(thread: Thread, type: LuaType): void {
        const callMetafieldType = thread.module.luaL_getmetafield(thread.address, -1, '__call')
        thread.pop()
        if (callMetafieldType !== LuaType.Function) {
            throw new TypeError(`cannot call a value of type ${LuaType[type]}: it has no __call metamethod`)
        }
    }
}

export default function createTypeExtension(state: LuaState, options?: FunctionCallOptions): FunctionTypeExtension {
    return new FunctionTypeExtension(state, options)
}
