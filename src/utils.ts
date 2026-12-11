/** Any thenable, not just a native promise: use `Promise.resolve` first to get `catch`/`finally`. */
export const isPromise = (target: unknown): target is PromiseLike<unknown> => {
    // Not `Promise.resolve(target) === target`: that allocates for every non-promise and calls a
    // bare thenable's `then`.
    return typeof target === 'object' && target !== null && typeof (target as PromiseLike<unknown>).then === 'function'
}

/**
 * A Lua longjmp passing through a JS callback, which must be rethrown rather than turned into a Lua
 * error. With `SUPPORT_LONGJMP=wasm` it is a `WebAssembly.Exception` the wasm caller resumes from.
 */
export const isEmscriptenUnwind = (value: unknown): boolean => {
    return value instanceof WebAssembly.Exception
}

/**
 * An array or typed array (Node `Buffer` included). `DataView` is excluded by its missing
 * `BYTES_PER_ELEMENT` rather than `instanceof`, which fails across realms.
 */
export const isSequence = (target: unknown): target is ArrayLike<unknown> => {
    return (
        Array.isArray(target) || (ArrayBuffer.isView(target) && (target as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT !== undefined)
    )
}
