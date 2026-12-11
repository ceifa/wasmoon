import { copy } from '../marshal.js'
import type LuaState from '../state.js'
import Thread from '../thread.js'
import TypeExtension from '../type-extension.js'
import { LUA_REGISTRYINDEX, LuaError } from '../types.js'

/**
 * Errors raised with a table, in any state: tells the object that table was read into from one JS
 * threw itself, which goes back into Lua the way any object does.
 */
const raisedWithTable = new WeakSet<LuaError>()

/** What a Lua table reads into JS as, and so what copying back makes a table again. */
const isPlainData = (value: unknown): value is object => {
    if (typeof value !== 'object' || value === null) {
        return false
    }
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === Array.prototype || prototype === null
}

/**
 * Only `message`, `name`, `stack` and own properties are reachable: nothing inherited, so an error
 * thrown into a state that copies its objects does not hand Lua a way back into JS.
 */
class ErrorTypeExtension extends TypeExtension<Error> {
    /**
     * What each {@link LuaError} was raised with, for values whose identity reading into JS loses
     * (above all a table, which arrives as a copy without its metatable). Released after the error.
     */
    private readonly raised = new WeakMap<LuaError, number>()
    private readonly raisedRegistry = new FinalizationRegistry((reference: number) => {
        if (!this.state.isClosed()) {
            this.state.module.luaL_unref(this.state.address, LUA_REGISTRYINDEX, reference)
        }
    })

    public constructor(state: LuaState, injectObject: boolean) {
        super(state, 'js_error')

        this.deferMetatable(() => ({
            __index: (error: Error, key: unknown) => {
                switch (key) {
                    case 'message':
                        return error.message
                    case 'name':
                        return error.name
                    case 'stack':
                        return error.stack
                    default:
                        return typeof key === 'string' && Object.hasOwn(error, key)
                            ? (error as unknown as Record<string, unknown>)[key]
                            : undefined
                }
            },
            // Not toString, whose `Error: ` prefix Lua errors do not have.
            __tostring: (error: Error) => error.message,
        }))

        if (injectObject) {
            state.set(
                'Error',
                copy({
                    create: (message: string | undefined) => {
                        if (message && typeof message !== 'string') {
                            throw new Error('message must be a string')
                        }

                        return new Error(message)
                    },
                }),
            )
        }
    }

    public keepRaised(error: LuaError, reference: number, isTable: boolean): void {
        this.raised.set(error, reference)
        this.raisedRegistry.register(error, reference)
        if (isTable) {
            raisedWithTable.add(error)
        }
    }

    public push(thread: Thread, error: Error): void {
        if (!(error instanceof LuaError) || !this.pushRaised(thread, error)) {
            this.pushReference(thread, error)
        }
    }

    /**
     * Back in Lua a {@link LuaError} is the value that was raised, not the envelope, whether raised
     * again or passed as an argument. False when there is nothing to give back: a nil, or a value
     * with no JS representation raised in another state.
     */
    private pushRaised(thread: Thread, error: LuaError): boolean {
        const reference = this.raised.get(error)
        if (reference !== undefined) {
            thread.module.lua_rawgeti(thread.address, LUA_REGISTRYINDEX, reference)
            return true
        }
        const value = error.luaValue
        // A coroutine is an address in the state that raised it, and nothing here keeps it alive.
        if (value === undefined || value === error || value instanceof Thread) {
            return false
        }
        // A table of another state is plain data by now, and a table again rather than a proxy.
        thread.pushValue(raisedWithTable.has(error) && isPlainData(value) ? copy(value) : value)
        return true
    }
}

export default function createTypeExtension(state: LuaState, injectObject: boolean): ErrorTypeExtension {
    return new ErrorTypeExtension(state, injectObject)
}
export type { ErrorTypeExtension }
