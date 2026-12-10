import { BoundMethod, LuaMarshalled, type LuaRawFunction, raw } from '../marshal'
import type LuaState from '../state'
import type Thread from '../thread'
import TypeExtension from '../type-extension'
import { LUA_REGISTRYINDEX, LuaReturn, type LuaAddress, type LuaRunOptions, LuaType } from '../types'
import { isEmscriptenUnwind } from '../utils'
import { reportIfUnobserved, SUSPEND } from '../async'

export type FunctionType = (...args: any[]) => Promise<any> | any

/** A Lua function as JS sees it, carrying the registry reference of the function it calls. */
type LuaFunction = FunctionType & Record<symbol, number | undefined>

/** The parts of the state's options that bear on calling a Lua function. */
export interface FunctionCallOptions {
    onAsyncError?: ((error: unknown) => void) | undefined
}

/**
 * What `async(fn)` returns, as a chunk that takes the JS function starting the run and gives back
 * the function doing the wrapping.
 */
const ASYNC_SOURCE = `local start = ...
return function(fn)
    return function(...) return start(fn, ...) end
end`

const UPVALUE_INDEX = LUA_REGISTRYINDEX - 1

function invokeWithStack(fn: FunctionType, self: unknown, thread: Thread, start: number, count: number): unknown {
    switch (count) {
        case 0:
            return fn.call(self)
        case 1:
            return fn.call(self, thread.getValue(start))
        case 2:
            return fn.call(self, thread.getValue(start), thread.getValue(start + 1))
        case 3:
            return fn.call(self, thread.getValue(start), thread.getValue(start + 1), thread.getValue(start + 2))
        default: {
            const args = new Array<unknown>(count)
            for (let i = 0; i < count; i++) {
                args[i] = thread.getValue(start + i)
            }
            return fn.apply(self, args)
        }
    }
}

export class FunctionTypeExtension extends TypeExtension<FunctionType> {
    private readonly functionRegistry = new FinalizationRegistry((func: number) => {
        if (!this.state.isClosed()) {
            this.state.module.luaL_unref(this.state.address, LUA_REGISTRYINDEX, func)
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
        const module = this.state.module
        if (!module.jsFunctionCFunction || module.lua_tocfunction(L, index) !== module.jsFunctionCFunction) {
            return undefined
        }
        module.lua_getupvalue(L, index, 1)
        const reference = module.getReferenceBox(L, -1)
        module.lua_pop(L, 1)
        return reference instanceof BoundMethod ? reference : undefined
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

                try {
                    let result: unknown
                    if (typeof reference === 'function') {
                        result = invokeWithStack(reference as FunctionType, undefined, calledThread, 1, argsQuantity)
                    } else if (reference instanceof BoundMethod) {
                        const { self } = reference
                        let start = 1
                        if (argsQuantity > 0) {
                            const argType = module.lua_type(calledL, 1)
                            if (
                                (argType === LuaType.Userdata && module.getReferenceBox(calledL, 1) === self) ||
                                (argType === LuaType.Function && calledThread.marshaller.functions.methodAt(calledL, 1)?.target === self)
                            ) {
                                // The receiver of a `:` call. The method is called on `self` either way.
                                start = 2
                            }
                        }
                        result = invokeWithStack(reference.target, self, calledThread, start, argsQuantity - start + 1)
                    } else if (reference instanceof LuaMarshalled && reference.as === 'raw') {
                        const count = (reference.target as LuaRawFunction)(calledThread, argsQuantity) as unknown
                        if (count === SUSPEND) {
                            return -1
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
                    calledThread.pushValue(err)
                    return module.lua_error(calledL)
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

    private releaseCallThread(callThread: Thread, failed: boolean): void {
        if (this.state.isClosed()) {
            this.pooledCallThreadInUse = false
            return
        }
        if (callThread !== this.pooledCallThread) {
            callThread.close()
            this.callbackContext!.pop()
            return
        }

        if (failed) {
            this.state.module.lua_resetthread(callThread.address)
            if (callThread.hookLost) {
                const retiredReference = this.pooledCallReference
                this.pooledCallThread = undefined
                this.pooledCallReference = 0
                this.pooledCallThreadInUse = false
                callThread.close()
                this.state.module.luaL_unref(this.callbackContext!.address, LUA_REGISTRYINDEX, retiredReference)
                return
            }
        }
        callThread.setTop(0)
        this.pooledCallThreadInUse = false
    }

    public push(thread: Thread, referent: FunctionType | LuaMarshalled<FunctionType>): void {
        this.ensureFunctionWrapper()
        this.pushReference(thread, referent, this.wrapClosure)
    }

    private readonly wrapClosure = (L: LuaAddress): void => this.state.module.wasmoon_push_jsfunction(L, this.functionWrapper)

    public getValue(thread: Thread, index: number): FunctionType {
        // A method a proxy handed out is the function it was read off as, which JS can construct.
        const method = this.methodAt(thread.address, index)
        if (method !== undefined) {
            return method.target as FunctionType
        }
        // Create a copy of the function
        thread.module.lua_pushvalue(thread.address, index)
        // Create a reference to the function which pops it from the stack
        const func = thread.module.luaL_ref(thread.address, LUA_REGISTRYINDEX)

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
                const module = callThread.module
                const internalType = module.wasmoon_rawgeti(callThread.address, LUA_REGISTRYINDEX, func)
                if (internalType !== LuaType.Function) {
                    this.assertHasCallMetamethod(callThread, internalType)
                }

                for (let i = 0; i < args.length; i++) {
                    callThread.pushValue(args[i])
                }

                // Resumed rather than pcalled, which costs the same and reports a yield as a status
                // this can name, instead of as Lua's error about yielding outside a coroutine.
                const status = callThread.resumeRaw(args.length)
                if (status === LuaReturn.Yield) {
                    throw new Error('cannot yield in a Lua function called synchronously from JS, wrap it with state.async to let it')
                }
                callThread.assertOk(status)
                result = module.readPointer(module.resultCountScratch) >= 1 ? callThread.getValue(1) : null
            } catch (err) {
                leaveRun()
                this.releaseCallThread(callThread, true)
                throw err
            }
            leaveRun()
            this.releaseCallThread(callThread, false)
            return result
        }

        this.functionRegistry.register(jsFunc, func)
        ;(jsFunc as LuaFunction)[this.luaFunction] = func

        return jsFunc
    }

    public isLuaFunction(value: unknown): value is FunctionType {
        return typeof value === 'function' && (value as LuaFunction)[this.luaFunction] !== undefined
    }

    public async(jsFunc: FunctionType, options?: LuaRunOptions): (...args: unknown[]) => Promise<unknown> {
        if (!this.isLuaFunction(jsFunc)) {
            throw new TypeError('async expects a Lua function obtained from this state')
        }
        return (...args) =>
            this.runCall((thread) => {
                // Read off the function on every call rather than once above: holding on to it is
                // what keeps its registry reference from being released.
                const func = (jsFunc as LuaFunction)[this.luaFunction]!
                const internalType = thread.module.lua_rawgeti(thread.address, LUA_REGISTRYINDEX, func)
                if (internalType !== LuaType.Function) {
                    this.assertHasCallMetamethod(thread, internalType)
                }
                for (const arg of args) {
                    thread.pushValue(arg)
                }
                return args.length
            }, options)
    }

    /**
     * Defines the Lua global `async`. What `async(fn)` returns is a Lua closure over `fn`, built by
     * {@link ASYNC_SOURCE}, rather than a JS function holding it: that way nothing has to be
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
                module.lua_xmove(caller.address, thread.address, valueCount)
                return valueCount - 1
            })
            caller.pushValue(onAsyncError ? reportIfUnobserved(run, onAsyncError) : run)
            return 1
        })
        // Compiled by the first call rather than for every state that injects it, most of which
        // never make one: loading it up front cost a quarter of creating the state.
        let wrap: number | undefined

        state.set(
            'async',
            raw((thread) => {
                const L = thread.address
                const type = module.lua_type(L, 1)
                if (type !== LuaType.Function) {
                    throw new TypeError(`async expects a function, got ${module.lua_typename(L, type)}`)
                }
                if (wrap === undefined) {
                    thread.loadString(ASYNC_SOURCE, { name: '=async' })
                    thread.pushValue(start)
                    module.lua_callk(L, 1, 1, 0, null)
                    wrap = module.luaL_ref(L, LUA_REGISTRYINDEX)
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
     * the count of -- as a run of its own, and resolves to its first result. A function that
     * returned nil resolves to undefined like one that returned nothing, rather than to the null
     * that `inject` marshals back into Lua as a sentinel, which is truthy there.
     */
    private runCall(prepare: (thread: Thread) => number, options?: LuaRunOptions): Promise<unknown> {
        if (this.state.isClosed()) {
            return Promise.reject(new Error('cannot call a Lua function after its state has been closed'))
        }
        return this.state.runAnchored(prepare, options, true)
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
