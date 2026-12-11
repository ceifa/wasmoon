import type LuaState from '../state.js'
import type Thread from '../thread.js'
import TypeExtension from '../type-extension.js'
import { type LuaGetCache, type LuaPushCache, LuaType } from '../types.js'

export type TableType = Record<any, any> | any[]

/**
 * The room one level of a copy asks for before it uses any: the table and one value for a push, a
 * key and a value for a read, and in both what marshalling the value puts on the stack meanwhile.
 * Asked for at every level because nothing else bounds how deep a value nests, and Lua checks
 * nothing on a push: past the end of the stack is somebody else's memory.
 */
const PUSH_SLOTS = 8
const READ_SLOTS = 8

class PushCache extends Map<unknown, number> {
    public constructor(public readonly stackIndex: number) {
        super()
    }
}

class TableTypeExtension extends TypeExtension<TableType> {
    public constructor(state: LuaState) {
        super(state, 'js_table')
    }

    public getValue(thread: Thread, index: number, cache?: LuaGetCache): TableType {
        // This is a map of Lua pointers to JS objects.
        const seenMap: LuaGetCache = cache ?? new Map()
        const pointer = thread.module.lua_topointer(thread.address, index)

        let table = seenMap.get(pointer) as TableType | undefined
        if (!table) {
            // Every level of a nested table keeps a key and a value on the stack while it is
            // walked, the first time to tell whether it is an array.
            thread.ensureStack(READ_SLOTS)
            const arrayLength = thread.module.emscripten._wasmoon_isarray(thread.address, index)
            table = arrayLength ? new Array(arrayLength) : {}

            // Registered before the values are read, so a table that contains itself resolves to
            // this same object rather than to a second copy of it.
            seenMap.set(pointer, table)
            this.readTableValues(thread, index, seenMap, table, arrayLength > 0)
        }

        return table
    }

    /**
     * Copies an object or array into a new Lua table. Handing the cache on to the values inside is
     * what makes the copy a deep one: a push that carries one copies the objects it meets, whatever
     * the state would otherwise do with them.
     */
    public push(thread: Thread, target: object, cache?: LuaPushCache): void {
        const { module, address: L } = thread
        const ownsCache = !(cache instanceof PushCache)
        let seenMap: PushCache
        // Every level of a nested object keeps its table on the stack while its values are pushed.
        thread.ensureStack(PUSH_SLOTS)
        if (ownsCache) {
            // One temporary table on the stack holds pushed copies for cycle/sharing resolution,
            // avoiding per-table luaL_ref/luaL_unref churn and permanent registry growth.
            seenMap = new PushCache(thread.getTop() + 1)
            module.lua_createtable(L, 0, 0)
        } else {
            seenMap = cache
            const existingSlot = seenMap.get(target)
            if (existingSlot !== undefined) {
                module.lua_rawgeti(L, seenMap.stackIndex, existingSlot)
                return
            }
        }

        let ok = false
        try {
            const tableIndex = thread.getTop() + 1
            const keys = Array.isArray(target) ? undefined : Object.keys(target)
            module.lua_createtable(L, keys ? 0 : (target as any[]).length, keys?.length ?? 0)
            const slot = seenMap.size + 1
            seenMap.set(target, slot)
            module.lua_pushvalue(L, tableIndex)
            module.lua_rawseti(L, seenMap.stackIndex, slot)

            if (!keys) {
                for (let i = 0; i < (target as any[]).length; i++) {
                    thread.pushValue((target as any[])[i], seenMap)
                    module.lua_rawseti(L, tableIndex, i + 1)
                }
            } else {
                for (const key of keys) {
                    const value = (target as Record<string, any>)[key]
                    if (key.includes('\0')) {
                        module.lua_pushstring(L, key)
                        thread.pushValue(value, seenMap)
                        module.lua_rawset(L, tableIndex)
                    } else {
                        thread.pushValue(value, seenMap)
                        module.lua_setfield(L, tableIndex, key)
                    }
                }
            }
            ok = true
        } finally {
            if (ownsCache) {
                if (ok) {
                    module.lua_remove(L, seenMap.stackIndex)
                } else {
                    thread.setTop(seenMap.stackIndex - 1)
                }
            }
        }
    }

    private readTableValues(thread: Thread, index: number, seenMap: LuaGetCache, table: TableType, isArray: boolean): void {
        const { module, address: L } = thread
        const keyIndex = thread.getTop() + 1
        const valueIndex = keyIndex + 1

        module.lua_pushnil(L)
        let i = 0
        try {
            while (module.lua_next(L, index)) {
                if (isArray) {
                    ;(table as any[])[i++] = thread.getValue(valueIndex, undefined, seenMap)
                } else {
                    ;(table as Record<string, any>)[this.readKey(thread, keyIndex)] = thread.getValue(valueIndex, undefined, seenMap)
                }
                module.lua_pop(L, 1)
            }
        } catch (error) {
            // A value with no JS representation stops the walk with its key and itself still here.
            thread.setTop(keyIndex - 1)
            throw error
        }
    }

    /**
     * A key as the JS property name, which is how Lua would print it. A string, the usual case, is
     * read in place: luaL_tolstring would look for a __tostring on it, push a copy and need a pop.
     */
    private readKey(thread: Thread, index: number): string {
        if (thread.module.lua_type(thread.address, index) === LuaType.String) {
            return thread.module.lua_tolstring(thread.address, index, null)
        }
        return thread.indexToString(index)
    }
}

export default function createTypeExtension(state: LuaState): TableTypeExtension {
    return new TableTypeExtension(state)
}
export type { TableTypeExtension }
