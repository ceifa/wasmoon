#include "lua.h"
/* Lua's own headers, for the one place below that reads the globals table without a call. */
#include "lstate.h"
#include "ltable.h"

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

/*
 * A global read or written from JS, where no Lua call is under the access to catch what it raises:
 * an __index or __newindex on the globals table is the script's code, and an error in it would
 * otherwise end in Lua's panic. The metatable is looked for at each access, since anything may
 * have set one in between, and only a table that has one pays for the pcall. In C so that this is
 * one call from JS either way, which is what the access costs to begin with.
 */

/* Whether the globals table has a metatable, read where lapi.c's getGlobalTable reads it: the
 * slot of the registry's array that lstate.c puts it in. Through the API it is three calls (the
 * table pushed, its metatable asked for, the stack put back) that cost as much again as the
 * access itself, and they are what is left for a registry not laid out that way. */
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

/* lua_getglobal, returning the type of the value it pushed or, negated, the status of the error
 * it pushed in its place. */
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

/* lua_setglobal of the value on top, returning the status. An error takes the value's place. */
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
