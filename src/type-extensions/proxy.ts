import { BoundMethod } from '../marshal.js'
import type LuaState from '../state.js'
import MultiReturn from '../multireturn.js'
import type Thread from '../thread.js'
import TypeExtension from '../type-extension.js'
import { type LuaAddress, LuaType } from '../types.js'
import { isEmscriptenUnwind, isSequence } from '../utils.js'

type AnyFunction = (...args: any[]) => any

/**
 * A sequence (array, typed array, Buffer) is indexed from 1 like a Lua one, to match `#` and ipairs,
 * which calls __index with 1, 2, 3... until nil. On any other object a number is the property it names.
 */
const toJsKey = (target: unknown, key: unknown): string | number => {
    switch (typeof key) {
        case 'number':
            return isSequence(target) ? key - 1 : key
        case 'string':
            return key
        default:
            throw new Error('Only strings or numbers can index js objects')
    }
}

class ProxyTypeExtension extends TypeExtension<any> {
    private readonly boundMethods = new WeakMap<object, WeakMap<AnyFunction, BoundMethod>>()
    private readonly constructors = new WeakMap<AnyFunction, AnyFunction>()

    public constructor(state: LuaState) {
        super(state, 'js_proxy')

        this.deferMetatable(() => ({
            __index: (self: any, key: unknown) => this.index(self, key),
            __newindex: (self: any, key: unknown, value: any) => {
                self[toJsKey(self, key)] = value
            },
            __tostring: (self: any) => self.toString?.() ?? typeof self,
            __len: (self: any) => self.length || 0,
            __pairs: (self: any) => {
                const isArray = isSequence(self)
                const keys: ArrayLike<any> = isArray ? self : Object.keys(self)
                let i = 0
                // A stateful iterator: the control value is ignored.
                return MultiReturn.of(
                    () => {
                        if (i >= keys.length) {
                            return undefined
                        }
                        const ret = isArray ? MultiReturn.of(i + 1, self[i]) : MultiReturn.of(keys[i], self[keys[i]])
                        i++
                        return ret
                    },
                    self,
                    null,
                )
            },
            __eq: (self: any, other: any) => self === other,
            __call: (self: any, ...args: any[]) => self(...args),
        }))
    }

    public push(thread: Thread, target: unknown): void {
        this.pushReference(thread, target)
    }

    /**
     * Also fills Lua's single metatable shared by all functions, so a method read off a proxy stays a
     * plain function (fast, and accepted wherever Lua wants one) whose members are still reachable:
     * `window.Date.now()`, `window.URL.new(href)`. Any other function indexes as Lua's do.
     */
    protected override defineMetatable(metamethods?: Record<string, unknown>): void {
        super.defineMetatable(metamethods)
        const { module, address: L } = this.state

        // Also the function the metatable is set through.
        const index = this.functionMetamethod('proxy_fn_index', (target, thread) => {
            thread.pushValue(thread.marshaller.proxies.index(target, thread.getValue(2)))
            return 1
        })
        module.lua_pushnil(L)
        module.wasmoon_push_jsfunction(L, index)
        const created = !module.lua_getmetatable(L, -1)
        if (created) {
            module.lua_createtable(L, 0, 3)
            module.lua_pushstring(L, 'protected metatable')
            module.lua_setfield(L, -2, '__metatable')
        }
        // One someone set before is only completed, never overwritten.
        if (module.lua_getfield(L, -1, '__index') === LuaType.Nil) {
            module.lua_pushvalue(L, -3)
            module.lua_setfield(L, -3, '__index')
        }
        module.lua_pop(L, 1)
        if (module.lua_getfield(L, -1, '__newindex') === LuaType.Nil) {
            const newindex = this.functionMetamethod('proxy_fn_newindex', (target, thread) => {
                target[toJsKey(target, thread.getValue(2))] = thread.getValue(3)
                return 0
            })
            module.lua_pushnil(L)
            module.wasmoon_push_jsfunction(L, newindex)
            module.lua_setfield(L, -3, '__newindex')
        }
        module.lua_pop(L, 1)
        module.lua_setmetatable(L, -2)
        module.lua_pop(L, 1)
    }

    /** Goes through the trampoline every JS function takes, so a call can suspend. */
    private functionMetamethod(key: string, body: (target: any, thread: Thread) => number): number {
        const { module } = this.state
        return module.sharedFunction(
            key,
            () => (L: LuaAddress) => {
                const thread = module.threadFor(L)
                const method = thread.marshaller.functions.methodAt(L, 1)
                if (method === undefined) {
                    module.luaL_where(L, 1)
                    module.lua_pushstring(L, 'attempt to index a function value')
                    module.lua_concat(L, 2)
                    return module.lua_error(L)
                }
                // A JS frame on the wasm stack: a getter can call back into Lua, and nothing under it can suspend.
                const canSuspend = module.stackCanSuspend
                const calling = module.callingL
                module.stackCanSuspend = false
                module.callingL = L
                try {
                    return body(method.target, thread)
                } catch (err) {
                    if (isEmscriptenUnwind(err)) {
                        throw err
                    }
                    return thread.raise(err)
                } finally {
                    module.stackCanSuspend = canSuspend
                    module.callingL = calling
                }
            },
            'ii',
        )
    }

    public index(self: any, key: unknown): unknown {
        const jsKey = toJsKey(self, key)
        const value = self[jsKey]
        if (typeof value === 'function') {
            // A defined class crosses as that class, and a Lua function only stored there
            // (`listeners[1]`) is not a method of anything.
            const { marshaller } = this.state
            return marshaller.hasClass(value) || marshaller.functions.isLuaFunction(value)
                ? value
                : this.bindMethod(self, value as AnyFunction)
        }
        // Lua has no `new`, and whether a function wants one cannot be told, so it is spelled `Class.new(...)`.
        if (value === undefined && jsKey === 'new' && typeof self === 'function') {
            return this.constructorOf(self as AnyFunction)
        }
        return value
    }

    private bindMethod(self: object, method: AnyFunction): BoundMethod {
        let methods = this.boundMethods.get(self)
        if (!methods) {
            methods = new WeakMap()
            this.boundMethods.set(self, methods)
        }
        let bound = methods.get(method)
        if (!bound) {
            bound = new BoundMethod(method, self)
            methods.set(method, bound)
        }
        return bound
    }

    /** One per function, so `Class.new == Class.new` in Lua. */
    private constructorOf(target: AnyFunction): AnyFunction {
        let construct = this.constructors.get(target)
        if (!construct) {
            construct = (...args: any[]) => Reflect.construct(target, args)
            this.constructors.set(target, construct)
        }
        return construct
    }
}

export default function createTypeExtension(state: LuaState): ProxyTypeExtension {
    return new ProxyTypeExtension(state)
}
export type { ProxyTypeExtension }
