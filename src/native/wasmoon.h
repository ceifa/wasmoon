/*
 * Included ahead of every source file of the build, Lua's own too (see utils/build-wasm.sh), which
 * is how lua_resume comes to call wasmoon_onresume without the Lua sources being touched: `from`
 * is that function's own parameter, the coroutine doing the resuming or NULL.
 */
struct lua_State;
void wasmoon_onresume(struct lua_State *L, struct lua_State *from);
#define luai_userstateresume(L, n) wasmoon_onresume(L, from)
