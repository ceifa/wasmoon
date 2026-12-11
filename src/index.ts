export { default as LuaRuntime } from './runtime.js'
export { default as LuaState, type LuaMemory } from './state.js'
export type { default as LuaGarbageCollector } from './gc.js'
export { default as LuaThread } from './thread.js'
export { default as LuaMultiReturn } from './multireturn.js'
export { copy, proxy, opaque, raw, LuaMarshalled, type LuaCopyOptions, type LuaMarshalMode, type LuaRawFunction } from './marshal.js'
export {
    default as LuaModule,
    type EmscriptenFS,
    type EmscriptenPath,
    type EnvironmentVariables,
    type LuaEmscriptenModule,
    type LuaFileSystem,
    type LuaModuleOptions,
} from './module.js'
export type { FunctionType } from './type-extensions/function.js'
export type { TableType } from './type-extensions/table.js'
// Named rather than `export *` to keep the other helpers in types.ts internal.
export {
    LuaError,
    LuaInterruptError,
    LuaTimeoutError,
    LuaInstructionLimitError,
    LuaAbortError,
    LuaReturn,
    LuaType,
    LuaEventCodes,
    LuaEventMasks,
    LUA_MULTRET,
    LUA_REGISTRYINDEX,
    LUAI_MAXSTACK,
    LUA_LIB_BITS,
    PointerSize,
    type LuaAddress,
    type LuaInjectName,
    type LuaLibName,
    type LuaLoadMode,
    type LuaWarnHandler,
    type CreateStateOptions,
    type LuaMemoryOptions,
    type LuaLimits,
    type LuaClass,
    type LuaClassOptions,
    type LuaTypeDefinition,
    type LuaGcOptions,
    type LuaGcMode,
    type LuaGcParam,
    type LuaRunOptions,
    type LuaLoadOptions,
    type LuaDoOptions,
    type LuaResumeResult,
    type LuaGetCache,
    type LuaPushCache,
} from './types.js'

import LuaRuntime from './runtime.js'
export default LuaRuntime
