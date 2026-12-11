import { copy, LuaMarshalled } from './marshal.js'
import type LuaState from './state.js'
import type Thread from './thread.js'
import { type LuaAddress, LUA_REGISTRYINDEX, type LuaGetCache, LuaType } from './types.js'

export interface MetatableOptions {
    /** Fail when the name is taken rather than leave the existing metatable alone. */
    exclusive?: boolean
    /**
     * False for a metatable that goes on Lua tables rather than reference boxes: no `__gc` releasing
     * a reference, and no protection from `getmetatable`.
     */
    boxed?: boolean
}

/** One way a kind of value crosses between JS and Lua, and the owner of the metatable that marks it in Lua. */
export default abstract class LuaTypeExtension<T> {
    public readonly name: string
    /** Owns this extension's metatable and function pointers, so its lifetime bounds theirs. */
    protected state: LuaState
    /**
     * Registry ref of a weak-valued table from reference index to the Lua value pushed for it, so the
     * same JS value pushes as the same Lua value. Weak so it never keeps a value alive: the entry goes
     * before the box's `__gc` releases the index it is keyed by. Per extension, so a value pushed
     * through two extensions never shares a userdata with the wrong metatable. Lazy.
     */
    private cacheReference = 0
    private deferredMetamethods: (() => Record<string, unknown>) | undefined

    public constructor(state: LuaState, name: string) {
        // Claimed here because the registry only learns of a name once its (maybe deferred) metatable exists.
        const { names } = state.marshaller
        if (names.has(name)) {
            throw new Error(`the name '${name}' is already taken in this state`)
        }
        names.add(name)

        this.state = state
        this.name = name
    }

    protected get pushedValueCacheReference(): number {
        if (!this.cacheReference) {
            const { module, address } = this.state
            module.lua_createtable(address, 0, 0)
            module.lua_createtable(address, 0, 1)
            module.lua_pushstring(address, 'v')
            module.lua_setfield(address, -2, '__mode')
            module.lua_setmetatable(address, -2)
            this.cacheReference = module.luaL_ref(address, LUA_REGISTRYINDEX)
        }
        return this.cacheReference
    }

    /**
     * A plain object among `metamethods` is copied into a table whatever `objects` says. Only fills a
     * metatable it created: one already registered under the name is left alone (or, if
     * `exclusive`, an error).
     */
    protected defineMetatable(metamethods: Record<string, unknown> = {}, { exclusive = false, boxed = true }: MetatableOptions = {}): void {
        const state = this.state
        const module = state.module
        const L = state.address

        const created = module.luaL_newmetatable(L, this.name) !== 0
        // luaL_newmetatable pushes the metatable whether it created it or found it.
        const metatableIndex = module.lua_gettop(L)
        try {
            if (created) {
                state.marshaller.owners.set(module.lua_topointer(L, metatableIndex), this)

                if (boxed) {
                    module.lua_pushstring(L, 'protected metatable')
                    module.lua_setfield(L, metatableIndex, '__metatable')

                    module.lua_pushcclosure(L, module.referenceGcFunction(), 0)
                    module.lua_setfield(L, metatableIndex, '__gc')
                }

                for (const key in metamethods) {
                    const value = metamethods[key]
                    state.pushValue(typeof value === 'object' && value !== null && !(value instanceof LuaMarshalled) ? copy(value) : value)
                    module.lua_setfield(L, metatableIndex, key)
                }
            } else if (exclusive) {
                throw new Error(`the name '${this.name}' is already taken in this state`)
            }
        } catch (error) {
            // Half a metatable would be found by the next attempt and taken for a whole one.
            if (created) {
                this.dropMetatable()
            }
            throw error
        } finally {
            module.lua_settop(L, metatableIndex - 1)
        }
    }

    /**
     * Undoes a definition that failed part way, freeing the name for the corrected one. Drops the
     * metatable only if this extension created it: one it merely found is somebody else's.
     */
    protected release(): void {
        this.state.marshaller.names.delete(this.name)
        this.dropMetatable()
    }

    private dropMetatable(): void {
        const { module, address: L, marshaller } = this.state
        if (module.luaL_getmetatable(L, this.name) !== LuaType.Nil) {
            const pointer = module.lua_topointer(L, -1)
            if (marshaller.owners.get(pointer) === this) {
                marshaller.owners.delete(pointer)
                module.lua_pushnil(L)
                module.lua_setfield(L, LUA_REGISTRYINDEX, this.name)
            }
        }
        module.lua_pop(L, 1)
    }

    /** Put off until the first push: building the metatable is most of what an extension costs a state. */
    protected deferMetatable(metamethods: () => Record<string, unknown>): void {
        this.deferredMetamethods = metamethods
    }

    /** The caller has already established that the value at `index` carries this extension's metatable. */
    public getValue(thread: Thread, index: number, _cache?: LuaGetCache): T {
        return thread.module.getReferenceBox(thread.address, index) as T
    }

    /**
     * Pushes `referent` boxed in a userdata with this extension's metatable, or the value already
     * pushed for it if Lua still holds one. `wrapClosure` replaces the box on top of the stack with
     * a closure over it, and that is what is pushed and cached.
     */
    protected pushReference(thread: Thread, referent: unknown, wrapClosure?: (L: LuaAddress) => void): void {
        if (this.deferredMetamethods !== undefined) {
            // Cleared only once the metatable exists, so a failure is retried by the next push.
            this.defineMetatable(this.deferredMetamethods())
            this.deferredMetamethods = undefined
        }

        const module = thread.module
        const L = thread.address
        const cachedType = wrapClosure === undefined ? LuaType.Userdata : LuaType.Function
        const cacheRef = this.pushedValueCacheReference

        const existingIndex = module.getRefIndex(referent)
        if (existingIndex !== undefined) {
            if (module.wasmoon_push_cached(L, cacheRef, existingIndex, cachedType)) {
                return
            }
        } else {
            module.lua_rawgeti(L, LUA_REGISTRYINDEX, cacheRef)
        }

        const pointer = module.pushReferenceBox(L, referent)

        if (LuaType.Nil === module.luaL_getmetatable(L, this.name)) {
            // Pops nil, the box and the cache table. Without a metatable the box has no __gc, so the
            // reference is released by hand.
            thread.pop(3)
            module.unref(pointer)
            throw new Error(`metatable not found: ${this.name}`)
        }

        // -1 is the metatable, -2 is the box.
        module.lua_setmetatable(L, -2)

        if (wrapClosure !== undefined) {
            wrapClosure(L)
        }

        // Cache the value, then drop the cache table from under it.
        module.lua_pushvalue(L, -1)
        module.lua_rawseti(L, -3, pointer)
        module.lua_remove(L, -2)
    }
}
