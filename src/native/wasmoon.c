#include "lauxlib.h"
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
static void (*resume_done_hook)(void);

static int wasmoon_jsfunction(lua_State *L) {
    lua_CFunction call_hook = (lua_CFunction)lua_touserdata(L, lua_upvalueindex(2));
    int n = call_hook(L);
    if (n == -1) {
        n = resume_hook(await_hook(L));
    }
    return n;
}

void wasmoon_set_await_hook(lua_CFunction hook, int (*resume)(int), void (*done)(void)) {
    await_hook = hook;
    resume_hook = resume;
    resume_done_hook = done;
}

/*
 * lua_resume for a run an await can suspend. A run that was suspended comes back to life from the
 * await hook's promise and ends with no JS frame under it, so this is the only place that can tell
 * the JS side its Lua is no longer running: the done hook, set along with the other two.
 */
int wasmoon_resume(lua_State *L, lua_State *from, int nargs, int *nres) {
    int status = lua_resume(L, from, nargs, nres);
    if (resume_done_hook) {
        resume_done_hook();
    }
    return status;
}

/* Pops the reference box already on the stack and pushes the closure over it and call_hook. */
void wasmoon_push_jsfunction(lua_State *L, lua_CFunction call_hook) {
    lua_pushlightuserdata(L, (void *)call_hook);
    lua_pushcclosure(L, wasmoon_jsfunction, 2);
}

/*
 * The debug hook that enforces a run's limits. Lua keeps a hook per coroutine and a new one copies
 * its creator's, which leaves a coroutine made outside of a limited run without it, and one made
 * inside of one with it for good. So each coroutine takes on, as it is resumed, what the coroutine
 * resuming it has: wasmoon_onresume is what Lua's luai_userstateresume expands to in this build
 * (see wasmoon.h). A hook the script set through the debug library is left alone unless one of the
 * two has ours.
 */

static lua_Hook limit_hook;

void wasmoon_set_limit_hook(lua_Hook hook) {
    limit_hook = hook;
}

void wasmoon_onresume(lua_State *L, lua_State *from) {
    if (limit_hook == NULL || from == NULL) {
        return;
    }
    if (lua_gethook(from) == limit_hook) {
        int count = lua_gethookcount(from);
        if (lua_gethook(L) != limit_hook || lua_gethookcount(L) != count) {
            lua_sethook(L, limit_hook, LUA_MASKCOUNT, count);
        }
    } else if (lua_gethook(L) == limit_hook) {
        lua_sethook(L, NULL, 0, 0);
    }
}

/*
 * What JS reaches for with no Lua call under it, where an error has nowhere to unwind to and ends
 * in Lua's panic. An __index or __newindex on the globals table and a __tostring are script code
 * that can raise, so each of these runs the access under a pcall of its own.
 */

/* Whether the globals table has no metatable, and so nothing an access to it could call. That is
 * nearly every state, which then skips the pcall: it costs several times what the access does. */
int wasmoon_globals_plain(lua_State *L) {
    lua_rawgeti(L, LUA_REGISTRYINDEX, LUA_RIDX_GLOBALS);
    int plain = !lua_getmetatable(L, -1);
    lua_pop(L, plain ? 1 : 2);
    return plain;
}

static int getglobal_protected(lua_State *L) {
    lua_getglobal(L, (const char *)lua_touserdata(L, 1));
    return 1;
}

/* lua_getglobal, returning the type of the value it pushed or, negated, the status of the error
 * it pushed in its place. */
int wasmoon_getglobal(lua_State *L, const char *name) {
    if (wasmoon_globals_plain(L)) {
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
    if (wasmoon_globals_plain(L)) {
        lua_setglobal(L, name);
        return LUA_OK;
    }
    lua_pushcfunction(L, setglobal_protected);
    lua_pushlightuserdata(L, (void *)name);
    lua_rotate(L, -3, -1);
    return lua_pcall(L, 2, 0, 0);
}

static int tolstring_protected(lua_State *L) {
    luaL_tolstring(L, 1, NULL);
    return 1;
}

/* luaL_tolstring, with what a value prints as without a __tostring when its own raised. */
const char *wasmoon_tolstring(lua_State *L, int idx, size_t *len) {
    idx = lua_absindex(L, idx);
    lua_pushcfunction(L, tolstring_protected);
    lua_pushvalue(L, idx);
    if (lua_pcall(L, 1, 1, 0) != LUA_OK) {
        lua_pop(L, 1);
        lua_pushfstring(L, "%s: %p", luaL_typename(L, idx), lua_topointer(L, idx));
    }
    return lua_tolstring(L, -1, len);
}
