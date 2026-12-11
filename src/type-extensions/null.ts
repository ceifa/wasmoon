import type LuaState from '../state.js'
import type Thread from '../thread.js'
import TypeExtension from '../type-extension.js'
import { LUA_REGISTRYINDEX } from '../types.js'

class NullTypeExtension extends TypeExtension<null> {
    private nullReference: number

    public constructor(state: LuaState) {
        super(state, 'js_null')

        this.defineMetatable({
            __index: () => undefined,
            __tostring: () => 'null',
            __eq: (self: unknown, other: unknown) => self === other,
        })

        // A box around an object nothing else holds makes the sentinel unique, and it reads back as null.
        this.pushReference(state, {})

        // Anchored in the registry because Lua code may reassign the `null` global.
        state.module.lua_pushvalue(state.address, -1)
        this.nullReference = state.module.luaL_ref(state.address, LUA_REGISTRYINDEX)

        state.module.lua_setglobal(state.address, 'null')
    }

    public getValue(): null {
        return null
    }

    public push(thread: Thread): void {
        thread.module.lua_rawgeti(thread.address, LUA_REGISTRYINDEX, this.nullReference)
    }
}

export default function createTypeExtension(state: LuaState): NullTypeExtension {
    return new NullTypeExtension(state)
}
export type { NullTypeExtension }
