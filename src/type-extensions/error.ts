import { copy } from '../marshal.js'
import type LuaState from '../state.js'
import Thread from '../thread.js'
import TypeExtension from '../type-extension.js'
import { LUA_REGISTRYINDEX, LuaError } from '../types.js'

/**
 * The errors raised with a table, in whichever state: what tells the object such a table was read
 * into from one that JS threw itself, which goes back into Lua the way any object does.
 */
const raisedWithTable = new WeakSet<LuaError>()

/** An object or array as a table read into JS is one, which is what copying it back makes of it again. */
const isPlainData = (value: unknown): value is object => {
    if (typeof value !== 'object' || value === null) {
        return false
    }
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === Array.prototype || prototype === null
}

/**
 * A JS `Error` in Lua: a read-only userdata that renders as its message and exposes `message`,
 * `name`, `stack` and whatever the error carries as own properties (`code`, `cause`, ...).
 * Nothing inherited is reachable, so an error thrown into a state that copies its objects does not
 * hand Lua a way back into JS.
 */
class ErrorTypeExtension extends TypeExtension<Error> {
    /**
     * The registry reference of what each {@link LuaError} was raised with, for the values that
     * reading into JS takes the identity from: a table, most of all, which arrives as a copy
     * without its metatable. Held for as long as the error is, and released after it.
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
            // The message rather than toString to avoid the Error: prefix being
            // added. This fits better with Lua errors.
            __tostring: (error: Error) => error.message,
        }))

        if (injectObject) {
            // Lastly create a static Error constructor.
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

    /** Hands `error` the registry reference of the value it was raised with, to release once it is gone. */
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
     * A {@link LuaError} is what an error raised in Lua crosses JS in, and back in Lua it is what
     * was raised rather than the envelope, whichever way it gets there: raised again, or handed to
     * an error handler as an argument. The very table when it was raised in this state, the JS
     * error a function threw, the message. False when there is nothing to give back, a nil or a
     * value with no JS representation raised somewhere else.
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
