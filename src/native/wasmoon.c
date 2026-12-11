#include "lauxlib.h"
#include "lua.h"
/* Lua's own headers, for the two places below that read what the API has no call for: the globals
 * table's metatable, and the instruction a JS function was called by. */
#include "ldebug.h"
#include "lopcodes.h"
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
 * The call hook runs the JS function and answers with how many values it pushed, or with one of
 * two requests. At -2 the function returned undefined, which is one nil: pushed from here, so that
 * a function returning nothing costs no call from JS to say so. At -1 the JS side has stashed a
 * promise and asked to suspend, and the await hook is reached from this wasm frame with no JS frame
 * in between, which is what JSPI needs to switch the stack. The await hook answers with a JS
 * reference, which the resume hook consumes synchronously to restore the linear-memory stack before
 * Lua can read it: no promise reaction can interleave that restore. Neither hook is set on a
 * platform without JSPI, where the call hook never returns -1.
 */

static lua_CFunction await_hook;
static int (*resume_hook)(int);

static int wasmoon_jsfunction(lua_State *L) {
    lua_CFunction call_hook = (lua_CFunction)lua_touserdata(L, lua_upvalueindex(2));
    int n = call_hook(L);
    if (n < 0) {
        if (n == -2) {
            lua_pushnil(L);
            return 1;
        }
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

/* The reference index boxed in the first upvalue of the JS function at idx, or 0 for anything
 * else: a Lua function, another C function, or one of these that was pushed over no box. */
int wasmoon_jsfunction_ref(lua_State *L, int idx) {
    if (lua_tocfunction(L, idx) != wasmoon_jsfunction) {
        return 0;
    }
    lua_getupvalue(L, idx, 1);
    /* The debug library can put anything in the upvalue of a C function, so only a full userdata
     * with room for the reference is read as the box. */
    int reference = 0;
    if (lua_type(L, -1) == LUA_TUSERDATA && lua_rawlen(L, -1) >= sizeof(int)) {
        reference = *(const int *)lua_touserdata(L, -1);
    }
    lua_pop(L, 1);
    return reference;
}

/*
 * Whether the JS function running at L was called as `object.name(...)` or `name(...)`, rather
 * than as `object:name(...)`, through a local or an upvalue, or from C, by pcall say. It is what
 * tells the receiver of a method call from an argument that happens to be the same value.
 *
 * Read off the bytecode of the caller rather than asked of lua_getinfo, whose "method" is only
 * what OP_SELF loads. That instruction takes the name as a short string among the first 256
 * constants of its function, and luaK_self lowers any other method call to the same OP_GETTABLE a
 * field access is: in a function with enough constants ahead of it, `object:name()` would read as
 * `object.name()` there. The lowering is recognised here by its shape instead. lua_getinfo also
 * walks the function from its first instruction to find what loaded a register, for every call,
 * where the instruction is a few before the call.
 *
 * Tied to the code generator of the Lua in ../../lua, as the test of the same name spells out.
 */

/* Whether instruction i sets register reg, by the rules of findsetreg in ldebug.c. */
static int sets_register(Instruction i, int reg) {
    OpCode op = GET_OPCODE(i);
    int a = GETARG_A(i);
    switch (op) {
        case OP_LOADNIL:
            return a <= reg && reg <= a + GETARG_B(i);
        case OP_TFORCALL:
            return reg >= a + 2;
        case OP_CALL:
        case OP_TAILCALL:
            return reg >= a;
        default:
            return testAMode(op) && reg == a;
    }
}

/* Whether a jump from before instruction `from` lands after it and no later than `to`: the code
 * between the two then runs on one path only, and what `from` did to a register may not be what
 * the register holds at `to`. Forward jumps only, as findsetreg counts them. */
static int jumped_over(const Proto *p, int from, int to) {
    for (int pc = 0; pc < from; pc++) {
        Instruction i = p->code[pc];
        if (GET_OPCODE(i) == OP_JMP) {
            int target = pc + 1 + GETARG_sJ(i);
            if (target > from && target <= to) {
                return 1;
            }
        }
    }
    return 0;
}

int wasmoon_called_with_dot(lua_State *L) {
    CallInfo *caller = L->ci->previous;
    /* Only an instruction of Lua code is a way of writing a call: not C, a hook or a finalizer. */
    if (!isLuacode(caller) || (caller->callstatus & CIST_FIN)) {
        return 0;
    }
    const Proto *p = ci_func(caller)->p;
    int at = pcRel(caller->u.l.savedpc, p);
    Instruction call = p->code[at];
    if (GET_OPCODE(call) != OP_CALL && GET_OPCODE(call) != OP_TAILCALL) {
        /* A metamethod or a for iterator, which nobody wrote as a call. */
        return 0;
    }
    int function = GETARG_A(call);
    /* What loaded the function is the nearest instruction before the call to set its register:
     * all that runs in between evaluates the arguments, into the registers above it. */
    for (int pc = at - 1; pc >= 0; pc--) {
        Instruction i = p->code[pc];
        if (!sets_register(i, function)) {
            continue;
        }
        switch (GET_OPCODE(i)) {
            case OP_GETTABLE:
                /* luaK_self without OP_SELF: the receiver copied to the register after the
                 * function's, then the method read off it by a name held in the one after that.
                 * An indexing expression never has its key that far up. */
                if (pc > 0 && GETARG_C(i) == function + 2) {
                    Instruction move = p->code[pc - 1];
                    if (GET_OPCODE(move) == OP_MOVE && GETARG_A(move) == function + 1 && GETARG_B(move) == GETARG_B(i)) {
                        return 0;
                    }
                }
                /* fallthrough */
            case OP_GETFIELD:
            case OP_GETTABUP:
            case OP_GETI:
            case OP_GETVARG:
                /* Unless it is one arm of an `and` or an `or`, where the function may as well be
                 * the local in the other: that reads as a call through a local. Looked for only
                 * here, on the way to the rarer answer, since it is a walk of the function. */
                return !jumped_over(p, pc, at);
            default:
                /* OP_SELF, and whatever else a function is called from: a local, an upvalue, the
                 * result of another call. */
                return 0;
        }
    }
    return 0;
}

/* A registry reference to the function at idx, with the number of parameters it declares written
 * to *nparams: what a JS wrapper around it needs, in the one call. A value that is only callable,
 * through a __call, declares none. */
int wasmoon_ref_function(lua_State *L, int idx, int *nparams) {
    lua_Debug ar;
    *nparams = 0;
    lua_pushvalue(L, idx);
    if (lua_isfunction(L, -1)) {
        lua_pushvalue(L, -1);
        lua_getinfo(L, ">u", &ar);
        *nparams = ar.nparams;
    }
    return luaL_ref(L, LUA_REGISTRYINDEX);
}

/* Whether L is a coroutine that died of an error a JS function raised: the frame the error left
 * on top, which a dead coroutine keeps, is one of the closures above. */
int wasmoon_raised_by_jsfunction(lua_State *L) {
    lua_Debug ar;
    if (lua_status(L) <= LUA_YIELD || !lua_getstack(L, 0, &ar)) {
        return 0;
    }
    lua_getinfo(L, "f", &ar);
    int raised = lua_tocfunction(L, -1) == wasmoon_jsfunction;
    lua_pop(L, 1);
    return raised;
}

/*
 * lua_pcall for a run started from JS, with a message handler that keeps the traceback: by the
 * time the call returns its frames are unwound, and only a handler sees them. What the handler
 * keeps waits in the registry under the thread it ran on, and is moved from there to the stack
 * as the call returns, so that nothing of one failure is left for the next to find.
 */

static int raised_by_jsfunction;

/* Run protected, since building the traceback can fail for lack of memory, and an error in a
 * message handler would take the place of the one being handled. */
static int capture_traceback(lua_State *L) {
    /* Level 0 is this function and level 1 the handler. */
    luaL_traceback(L, L, NULL, 2);
    lua_rawsetp(L, LUA_REGISTRYINDEX, L);
    return 0;
}

static int traceback_handler(lua_State *L) {
    lua_Debug ar;
    raised_by_jsfunction = 0;
    if (lua_getstack(L, 1, &ar)) {
        lua_getinfo(L, "f", &ar);
        raised_by_jsfunction = lua_tocfunction(L, -1) == wasmoon_jsfunction;
        lua_pop(L, 1);
    }
    lua_pushcfunction(L, capture_traceback);
    if (lua_pcall(L, 0, 0, 0) != LUA_OK) {
        lua_pop(L, 1);
    }
    /* The error value, as it was raised. */
    return 1;
}

/*
 * Returns LUA_OK with the results on the stack, as lua_pcall does. On an error it returns the
 * status, plus 0x100 when the error was raised by a JS function, and leaves two values: the
 * traceback, or nil when there is none, and above it the error value. With 0x200 in the status
 * there was no room on the stack for any of this, and the error value is all there is.
 *
 * One of these can run inside another on the same thread: a __close handler of the outer call,
 * run as its error unwinds and so after its handler has kept the traceback, that calls a JS
 * function making a call of its own. What the outer one has under the key is set aside on the
 * stack for the length of the inner call, and so is the flag.
 */
int wasmoon_pcall(lua_State *L, int nargs, int nresults) {
    int handler = lua_gettop(L) - nargs;
    /* The handler and what is set aside going in, a traceback over a call that took no arguments
     * and the nil that clears the key coming out. */
    if (!lua_checkstack(L, 3)) {
        int status = lua_pcall(L, nargs, nresults, 0);
        return status == LUA_OK ? LUA_OK : status | 0x200;
    }
    int outer_raised_by_jsfunction = raised_by_jsfunction;
    int nested = lua_rawgetp(L, LUA_REGISTRYINDEX, L) != LUA_TNIL;
    if (nested) {
        lua_insert(L, handler++);
        lua_pushnil(L);
        lua_rawsetp(L, LUA_REGISTRYINDEX, L);
    } else {
        lua_pop(L, 1);
    }
    lua_pushcfunction(L, traceback_handler);
    lua_insert(L, handler);
    int status = lua_pcall(L, nargs, nresults, handler);
    int raised = 0;
    if (status == LUA_OK) {
        lua_remove(L, handler);
    } else {
        /* The handler's slot becomes the traceback's. It ran for a runtime error only, so after
         * any other there is nothing under the key, or nothing that belongs to this failure. */
        int captured = status == LUA_ERRRUN && lua_rawgetp(L, LUA_REGISTRYINDEX, L) == LUA_TSTRING;
        if (!captured) {
            lua_settop(L, handler + 1);
            lua_pushnil(L);
        }
        lua_replace(L, handler);
        raised = captured && raised_by_jsfunction;
    }
    /* What the outer call had goes back under the key, moved rather than copied: the results of a
     * call that succeeded leave no slot to spare. Otherwise the key is cleared of this failure. */
    if (nested) {
        lua_rotate(L, handler - 1, -1);
        lua_rawsetp(L, LUA_REGISTRYINDEX, L);
    } else if (status != LUA_OK) {
        lua_pushnil(L);
        lua_rawsetp(L, LUA_REGISTRYINDEX, L);
    }
    raised_by_jsfunction = outer_raised_by_jsfunction;
    return raised ? status | 0x100 : status;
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
