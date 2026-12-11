import { BoundMethod, LuaMarshalled, type LuaRawFunction, raw } from '../marshal.js'
import type LuaState from '../state.js'
import type Thread from '../thread.js'
import TypeExtension from '../type-extension.js'
import { LUA_REGISTRYINDEX, LuaReturn, type LuaAddress, type LuaRunOptions, LuaType } from '../types.js'
import { isEmscriptenUnwind } from '../utils.js'
import { reportIfUnobserved, SUSPEND } from '../async.js'

export type FunctionType = (...args: any[]) => Promise<any> | any

/** A Lua function as JS sees it, carrying the registry reference of the function it calls. */
type LuaFunction = FunctionType & Record<symbol, number | undefined>

/** The parts of the state's options that bear on calling a Lua function. */
export interface FunctionCallOptions {
    onAsyncError?: ((error: unknown) => void) | undefined
}

/**
 * What `async(fn)` returns, as a chunk that takes the JS function starting the run and gives back
 * the function doing the wrapping. The wrapper declares as many parameters as `fn` does, so that it
 * reads as `fn` to whatever counts them: Express tells an error handler by its four. Calling it is
 * no different for that, since a parameter left out is a nil to `fn` either way.
 */
const asyncSource = (parameterCount: number): string => {
    const parameters = Array.from({ length: parameterCount }, (_, index) => `a${index + 1}, `).join('')
    return `local start = ...
return function(fn)
    return function(${parameters}...) return start(fn, ${parameters}...) end
end`
}
/** Past this a wrapper is left taking `...` alone: it and its call both have to fit in 255 registers. */
const MAX_ASYNC_PARAMETERS = 100

const UPVALUE_INDEX = LUA_REGISTRYINDEX - 1

/** What it answers with to have the stack suspended on the promise an `:await()` stashed. */
const SUSPENDED = -1

/** The weak reference to the JS side of a Lua function, with the registry reference that side holds. */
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
     * The JS side of each Lua function that JS still holds, by the address of the function, so
     * that reading a function twice gives the one wrapper: `emitter.off(name, listener)` and a
     * `Set` of callbacks go by identity. The wrapper holds the registry reference that keeps its
     * function alive, so for as long as an entry is here its address cannot be another function's.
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
     * Keys the registry reference on each Lua function handed to JS, which is how {@link async}
     * finds the function to run. A symbol of this state's own, so another state's function does not
     * answer to it, and a property rather than a WeakMap entry, which was slower to create.
     */
    private readonly luaFunction = Symbol('wasmoon.luaFunction')

    private functionWrapper = 0
    private callbackContext: Thread | undefined
    /**
     * One call thread kept ready instead of a `lua_newthread` per call, created on first use so
     * states that never call Lua functions from JS pay nothing for it.
     */
    private pooledCallThread: Thread | undefined
    private pooledCallReference = 0
    private pooledCallThreadInUse = false
    private readonly onAsyncError: ((error: unknown) => void) | undefined

    public constructor(state: LuaState, options: FunctionCallOptions = {}) {
        super(state, 'js_function')
        this.onAsyncError = options.onAsyncError
        // Nothing but the box's own __gc: deferred until the first JS function is pushed.
        this.deferMetatable(() => ({}))
    }

    /** The proxy method the function at `index` was pushed for, if it was pushed for one. */
    public methodAt(L: LuaAddress, index: number): BoundMethod | undefined {
        const reference = this.jsFunctionAt(L, index)
        return reference instanceof BoundMethod ? reference : undefined
    }

    /** What the function at `index` was pushed for, if a JS value was pushed as it. */
    private jsFunctionAt(L: LuaAddress, index: number): unknown {
        const module = this.state.module
        if (!module.jsFunctionCFunction || module.lua_tocfunction(L, index) !== module.jsFunctionCFunction) {
            return undefined
        }
        module.lua_getupvalue(L, index, 1)
        // The debug library can put anything in the upvalue of a C function, and only a userdata
        // is read as the box.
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
                // The upvalue is always the userdata a push closed this wrapper over, so the
                // metatable check luaL_checkudata does is skipped on the common path.
                const reference = module.getReferenceBox(calledL, UPVALUE_INDEX)
                const argsQuantity = module.lua_gettop(calledL)

                // From here on there is a JS frame on the wasm stack, which nothing reached through
                // it can suspend: not the function itself calling back into Lua, and not the
                // script's code that marshalling can run, a finalizer or a metamethod. A raw
                // function is left to say so itself, since `:await()` is one.
                const canSuspend = module.stackCanSuspend
                // And whatever it calls back into Lua is nested in this coroutine.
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
                            // The receiver of a `:` call. The method is called on `self` either way.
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
     * Gives a call thread back. One whose call failed still has the to-be-closed variables the
     * error left pending, which are closed here, while the limits of the call still hold for the
     * `__close` handlers that takes.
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
        // The JS side of one of this state's own Lua functions is that function again. Only the
        // wrapper itself: a Proxy around it answers to the symbol too, and so does a function the
        // properties were copied to, and those are JS functions with something of their own to do.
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

        // A JS function that Lua hands back is the function it was. So is a method a proxy handed
        // out, which is the function it was read off as, and which JS can construct.
        const reference = this.jsFunctionAt(L, index)
        if (typeof reference === 'function') {
            return reference as FunctionType
        }
        if (reference instanceof BoundMethod) {
            return reference.target as FunctionType
        }

        if (entry !== undefined) {
            // The wrapper is gone and its finalizer has yet to run: the reference it held is
            // released here, and that finalizer finds the entry taken.
            this.unref(entry.func)
        }
        // A reference to the function, which is what keeps it alive for as long as JS can call it,
        // and the number of parameters it declares.
        module.lua_pushvalue(L, index)
        const func = module.luaL_ref(L, LUA_REGISTRYINDEX)
        // A value that is only callable, through a __call, declares none.
        const parameterCount = module.lua_type(L, index) === LuaType.Function ? module.parameterCount(L, index) : 0

        const jsFunc = (...args: any[]): any => {
            this.assertCallable()

            // A call can leave its thread in an inconsistent state, so each one gets a thread that
            // is either fresh or has been reset since the last call.
            const callThread = this.acquireCallThread()
            // A call is a run: under the state's limits, and inside those of the run that made it.
            const leaveRun = callThread.enterRun(undefined, true)
            let result: unknown
            try {
                // Spelled out rather than shared with async through a helper: this is the call
                // the interop benchmarks measure, and the extra frame showed up in them.
                const internalType = callThread.module.lua_rawgeti(callThread.address, LUA_REGISTRYINDEX, func)
                if (internalType !== LuaType.Function) {
                    this.assertHasCallMetamethod(callThread, internalType)
                }

                callThread.ensureArgumentStack(args.length)
                for (let i = 0; i < args.length; i++) {
                    callThread.pushValue(args[i])
                }

                // Resumed rather than pcalled, which costs the same and reports a yield as a status
                // this can name, instead of as Lua's error about yielding outside a coroutine.
                const resumed = callThread.resume(args.length)
                if (resumed.result === LuaReturn.Yield) {
                    throw new Error('cannot yield in a Lua function called synchronously from JS, wrap it with state.async to let it')
                }
                callThread.assertOk(resumed.result)
                // A function that returned nothing returned what one in JS does.
                result = resumed.resultCount >= 1 ? callThread.getValue(1) : undefined
            } catch (err) {
                // The thread first, which runs what the error left to close under this run.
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
            // What `length` is to a JS function, and what an API that counts the parameters of a
            // callback goes by: Express tells an error handler from a middleware that way.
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
                // Read off the function on every call rather than once above: holding on to it is
                // what keeps its registry reference from being released.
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
            // The asynchronous function takes what the synchronous one does.
            Object.defineProperty(run, 'length', { value: jsFunc.length, configurable: true })
        }
        return run
    }

    /**
     * Defines the Lua global `async`. What `async(fn)` returns is a Lua closure over `fn`, built by
     * {@link asyncSource}, rather than a JS function holding it: that way nothing has to be
     * collected across the two heaps, and the arguments of a call move from one Lua stack to
     * another without ever becoming JS values.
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
        // Compiled by the first call rather than for every state that injects it, most of which
        // never make one: loading it up front cost a quarter of creating the state. One for each
        // number of parameters a wrapped function has declared so far.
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

    /**
     * Runs what `prepare` leaves on a new thread -- a function, and as many arguments as it returns
     * the count of -- as a run of its own, and resolves to its first result.
     */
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

    /** Throws unless the non-function on top of the stack, a value of `type`, can be called anyway. */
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
