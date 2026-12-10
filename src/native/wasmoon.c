#include "lua.h"

/* Matches the iteration order used to copy a table into a JS array. Empty tables
 * remain objects. This walk leaves the stack unchanged and invokes no metamethods. */
int wasmoon_isarray(lua_State *L, int idx) {
    if (lua_rawlen(L, idx) == 0) {
        return 0;
    }
    idx = lua_absindex(L, idx);
    lua_Integer count = 0;
    lua_pushnil(L);
    while (lua_next(L, idx)) {
        if (!lua_isinteger(L, -2) || lua_tointeger(L, -2) != ++count) {
            lua_pop(L, 2);
            return 0;
        }
        lua_pop(L, 1);
    }
    return (int)count;
}

/* Looks up a cached pushed value in a registry weak table. On hit leaves only the value on the
 * stack and returns 1; on miss leaves the cache table on the stack for the caller to store into. */
int wasmoon_push_cached(lua_State *L, int cacheRef, int index, int expectedType) {
    lua_rawgeti(L, LUA_REGISTRYINDEX, cacheRef);
    if (lua_rawgeti(L, -1, index) == expectedType) {
        lua_remove(L, -2);
        return 1;
    }
    lua_pop(L, 1);
    return 0;
}

/* Returns the address of the value's metatable without leaving it on the stack, or NULL. */
const void *wasmoon_metatable_ptr(lua_State *L, int idx) {
    if (!lua_getmetatable(L, idx)) {
        return NULL;
    }
    const void *ptr = lua_topointer(L, -1);
    lua_pop(L, 1);
    return ptr;
}

/*
 * Twins of the lua_Integer entry points that take a double where the originals take a 64 bit
 * integer. lua_Integer crosses the wasm boundary as a BigInt, so pushing a plain JS number would
 * otherwise convert to BigInt on every call; these let a number that is a safe integer skip that.
 */

void wasmoon_pushinteger(lua_State *L, double n) {
    lua_pushinteger(L, (lua_Integer)n);
}

int wasmoon_geti(lua_State *L, int idx, double n) {
    return lua_geti(L, idx, (lua_Integer)n);
}

int wasmoon_rawgeti(lua_State *L, int idx, double n) {
    return lua_rawgeti(L, idx, (lua_Integer)n);
}

void wasmoon_seti(lua_State *L, int idx, double n) {
    lua_seti(L, idx, (lua_Integer)n);
}

void wasmoon_rawseti(lua_State *L, int idx, double n) {
    lua_rawseti(L, idx, (lua_Integer)n);
}

/*
 * The closure every JS function is pushed as. Its first upvalue is the reference box the function
 * extension reads; its second is the call hook, a lua_CFunction stored as light userdata.
 *
 * The call hook runs the JS function. When it returns -1 the JS side has stashed a promise and
 * asked to suspend, and the await hook is reached from this wasm frame with no JS frame in between,
 * which is what JSPI needs to switch the stack. The await hook answers with a JS reference, which
 * the resume hook consumes synchronously to restore the linear-memory stack before Lua can read
 * it: no promise reaction can interleave that restore. Neither hook is set on a platform without
 * JSPI, where the call hook never returns -1.
 */

static lua_CFunction await_hook;
static int (*resume_hook)(int);

static int wasmoon_jsfunction(lua_State *L) {
    lua_CFunction call_hook = (lua_CFunction)lua_touserdata(L, lua_upvalueindex(2));
    int n = call_hook(L);
    if (n == -1) {
        n = resume_hook(await_hook(L));
    }
    return n;
}

void wasmoon_set_await_hook(lua_CFunction hook, int (*resume)(int)) {
    await_hook = hook;
    resume_hook = resume;
}

/* Pops the reference box already on the stack and pushes the closure over it and call_hook. */
void wasmoon_push_jsfunction(lua_State *L, lua_CFunction call_hook) {
    lua_pushlightuserdata(L, (void *)call_hook);
    lua_pushcclosure(L, wasmoon_jsfunction, 2);
}
