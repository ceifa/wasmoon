import { LuaMarshalled } from './marshal.js'
import type Thread from './thread.js'
import type LuaTypeExtension from './type-extension.js'
import type ClassTypeExtension from './type-extensions/class.js'
import type DefinedTypeExtension from './type-extensions/defined.js'
import type { ErrorTypeExtension } from './type-extensions/error.js'
import type { FunctionTypeExtension } from './type-extensions/function.js'
import type { NullTypeExtension } from './type-extensions/null.js'
import type { PromiseTypeExtension } from './type-extensions/promise.js'
import type { ProxyTypeExtension } from './type-extensions/proxy.js'
import type { TableTypeExtension } from './type-extensions/table.js'
import type { UserdataTypeExtension } from './type-extensions/userdata.js'
import { type LuaAddress, type LuaGetCache, type LuaPushCache, LuaType } from './types.js'
import { isPromise } from './utils.js'

/**
 * The order a value is pushed by, top to bottom:
 *
 * 1. A `copy`, `proxy`, `opaque` or `raw` wrapper.
 * 2. A `defineType` type that matches it, the most recently defined first.
 * 3. A `defineClass` class, for its instances (most derived first) and for itself.
 * 4. What it is: `null`, a function, a promise, an `Error`, and lastly any other object, proxied
 *    or copied as `objects` says.
 */
export default class Marshaller {
    public objects: 'proxy' | 'copy' = 'proxy'

    public functions!: FunctionTypeExtension
    public tables!: TableTypeExtension
    public proxies!: ProxyTypeExtension
    public promises!: PromiseTypeExtension
    public errors!: ErrorTypeExtension
    public opaques!: UserdataTypeExtension
    /** Only when the state injects `null`; otherwise a JS null is nil. */
    public nulls: NullTypeExtension | undefined

    /**
     * Keyed by metatable address, not `__name`, so a script's own metatable cannot pass a value off
     * as a reference box. The metatables are registry anchored, so an address is never reused.
     */
    public readonly owners = new Map<LuaAddress, LuaTypeExtension<unknown>>()
    public readonly names = new Set<string>()

    private readonly types: DefinedTypeExtension[] = []
    private readonly typesByName = new Map<string, DefinedTypeExtension>()
    private readonly classesByPrototype = new Map<object, ClassTypeExtension>()
    private readonly classesByConstructor = new Map<unknown, ClassTypeExtension>()

    public addType(type: DefinedTypeExtension): void {
        // Most recent first, so a later definition can take a narrower slice of an earlier one.
        this.types.unshift(type)
        if (type.readsByName) {
            this.typesByName.set(type.name, type)
        }
    }

    public hasClass(ctor: unknown): boolean {
        return this.classesByConstructor.has(ctor)
    }

    public addClass(type: ClassTypeExtension): void {
        this.classesByPrototype.set(type.ctor.prototype, type)
        this.classesByConstructor.set(type.ctor, type)
    }

    /** Only for what is not a primitive: an object, a function, or null. */
    public push(thread: Thread, value: unknown, cache?: LuaPushCache): void {
        if (value === null) {
            if (this.nulls) {
                this.nulls.push(thread)
            } else {
                thread.module.lua_pushnil(thread.address)
            }
            return
        }

        if (value instanceof LuaMarshalled) {
            this.pushMarshalled(thread, value, cache)
            return
        }

        const types = this.types
        for (let i = 0; i < types.length; i++) {
            if (types[i]!.push(thread, value, cache)) {
                return
            }
        }

        if (typeof value === 'function') {
            const type = this.classesByConstructor.size === 0 ? undefined : this.classesByConstructor.get(value)
            if (type) {
                type.classObject.push(thread)
            } else {
                this.functions.push(thread, value as (...args: any[]) => unknown)
            }
            return
        }

        if (typeof value !== 'object') {
            throw new Error(`The type '${typeof value}' is not supported by Lua`)
        }

        if (this.classesByPrototype.size !== 0) {
            for (let proto = Object.getPrototypeOf(value); proto !== null; proto = Object.getPrototypeOf(proto)) {
                const type = this.classesByPrototype.get(proto)
                if (type) {
                    type.push(thread, value)
                    return
                }
            }
        }

        if (isPromise(value)) {
            this.promises.push(thread, value)
        } else if (value instanceof Error) {
            this.errors.push(thread, value)
        } else if (cache !== undefined || this.objects === 'copy') {
            // A cache means a value inside a table being copied, and a copy is deep.
            this.tables.push(thread, value, cache)
        } else {
            this.proxies.push(thread, value)
        }
    }

    public get(thread: Thread, index: number, type: LuaType, cache?: LuaGetCache): unknown {
        if (type === LuaType.Function) {
            return this.functions.getValue(thread, index)
        }

        if (type === LuaType.Table || type === LuaType.Userdata) {
            const { module, address: L } = thread
            const metatablePtr = module.wasmoon_metatable_ptr(L, index)
            if (metatablePtr) {
                let owner: LuaTypeExtension<unknown> | undefined = this.owners.get(metatablePtr)
                // Tables only: a reference box must never be recognised by a `__name` a script can write.
                if (owner === undefined && type === LuaType.Table && this.typesByName.size !== 0 && module.lua_getmetatable(L, index)) {
                    if (module.lua_getfield(L, -1, '__name') === LuaType.String) {
                        owner = this.typesByName.get(module.lua_tolstring(L, -1, null))
                    }
                    module.lua_pop(L, 2)
                }
                if (owner !== undefined) {
                    return owner.getValue(thread, index, cache)
                }
            }
            if (type === LuaType.Table) {
                return this.tables.getValue(thread, index, cache)
            }
        }

        // Not a pointer: that would fail only once used, and could not be pushed back into Lua.
        const typeName = thread.module.lua_typename(thread.address, type)
        const metatableName = type === LuaType.Userdata ? thread.getMetatableName(index) : undefined
        const withMetatable = metatableName ? ` with metatable '${metatableName}'` : ''
        throw new TypeError(
            `the Lua type '${typeName}'${withMetatable} has no JS representation; define a type to handle it, ` +
                `or read the address with getPointer`,
        )
    }

    private pushMarshalled(thread: Thread, wrapped: LuaMarshalled, cache: LuaPushCache | undefined): void {
        const { target } = wrapped
        // A primitive crosses one way only, whatever the wrapper says.
        if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
            thread.pushValue(target)
            return
        }

        switch (wrapped.as) {
            case 'opaque':
                this.opaques.push(thread, target)
                break
            case 'proxy':
                this.proxies.push(thread, target)
                break
            case 'raw':
            case 'method':
                this.functions.push(thread, wrapped as LuaMarshalled<(...args: any[]) => unknown>)
                break
            case 'copy':
                if (typeof target === 'function') {
                    this.functions.push(thread, target as (...args: any[]) => unknown)
                } else {
                    this.tables.push(thread, target, cache)
                    // An object met twice in one push is one table: the first metatable given stays.
                    if (wrapped.metatable && thread.module.wasmoon_metatable_ptr(thread.address, -1) !== 0) {
                        break
                    }
                }
                if (wrapped.metatable) {
                    thread.setMetatable(-1, wrapped.metatable)
                }
                break
        }
    }
}
