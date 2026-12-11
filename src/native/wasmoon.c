#include "lua.h"
/* Internal headers, for globals_have_metatable. */
#include "lstate.h"
#include "ltable.h"

/* Must match the order the JS side copies a table into an array in. Empty tables stay objects.
 * Leaves the stack unchanged and invokes no metamethods. */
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

/* On hit leaves only the cached value on the stack and returns 1; on miss leaves the cache table
 * for the caller to store into. */
int wasmoon_push_cached(lua_State *L, int cacheRef, int index, int expectedType) {
    lua_rawgeti(L, LUA_REGISTRYINDEX, cacheRef);
    if (lua_rawgeti(L, -1, index) == expectedType) {
        lua_remove(L, -2);
        return 1;
    }
    lua_pop(L, 1);
    return 0;
}

const void *wasmoon_metatable_ptr(lua_State *L, int idx) {
    if (!lua_getmetatable(L, idx)) {
        return NULL;
    }
    const void *ptr = lua_topointer(L, -1);
    lua_pop(L, 1);
    return ptr;
}

/* Twins of the lua_Integer entry points taking a double: lua_Integer crosses the wasm boundary as a
 * BigInt, and these let a safe-integer JS number skip that conversion. */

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
 * The closure every JS function is pushed as. Upvalue 1 is the reference box the function extension
 * reads; upvalue 2 is the call hook, stored as light userdata.
 *
 * A call hook returning -1 means the JS side stashed a promise and wants to suspend. The await hook
 * is called from this wasm frame so no JS frame sits in between, which JSPI needs to switch stacks.
 * The resume hook consumes its result synchronously, restoring the linear-memory stack before Lua
 * reads it, so no promise reaction can interleave. Without JSPI neither hook is set and the call
 * hook never returns -1.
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

/*
 * Global access from JS has no Lua call under it, so an error from an __index/__newindex on the
 * globals table would end in a panic. Only a globals table with a metatable (checked on every
 * access, since one may be set at any time) pays for the pcall. In C to keep it one call from JS.
 */

/* Reads the globals table where lapi.c's getGlobalTable does, avoiding three API calls that cost as
 * much as the access itself. The API path is the fallback for a registry not laid out that way. */
static int globals_have_metatable(lua_State *L) {
    Table *registry = hvalue(&G(L)->l_registry);
    if (l_likely(LUA_RIDX_GLOBALS <= registry->asize)) {
        return gco2t(getArrVal(registry, LUA_RIDX_GLOBALS - 1)->gc)->metatable != NULL;
    }
    lua_rawgeti(L, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);
    int found = lua_getmetatable(L, -1);
    lua_pop(L, found ? 2 : 1);
    return found;
}

static int getglobal_protected(lua_State *L) {
    lua_getglobal(L, (const char *)lua_touserdata(L, 1));
    return 1;
}

/* Returns the pushed value's type, or the negated status with the error pushed in its place. */
int wasmoon_getglobal(lua_State *L, const char *name) {
    if (!globals_have_metatable(L)) {
        return lua_getglobal(L, name);
    }
    lua_pushcfunction(L, getglobal_protected);
    lua_pushlightuserdata(L, (void *)name);
    int status = lua_pcall(L, 1, 1, 0);
    return status == LUA_OK ? lua_type(L, -1) : -status;
}

static int setglobal_protected(lua_State *L) {
    lua_setglobal(L, (const char *)lua_touserdata(L, 1));
    return 0;
}

/* Returns the status; on error the error object replaces the value. */
int wasmoon_setglobal(lua_State *L, const char *name) {
    if (!globals_have_metatable(L)) {
        lua_setglobal(L, name);
        return LUA_OK;
    }
    lua_pushcfunction(L, setglobal_protected);
    lua_pushlightuserdata(L, (void *)name);
    lua_rotate(L, -3, -1);
    return lua_pcall(L, 2, 0, 0);
}
