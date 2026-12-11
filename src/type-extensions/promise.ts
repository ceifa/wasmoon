import { copy, type LuaRawFunction, raw } from '../marshal.js'
import type LuaState from '../state.js'
import type Thread from '../thread.js'
import TypeExtension from '../type-extension.js'
import { isPromise } from '../utils.js'
import { SUSPEND } from '../async.js'

/** A bare thenable has only `then`: adopting it gives it catch/finally/await, and costs a native promise nothing. */
const asPromise = (self: unknown): Promise<any> => {
    if (!isPromise(self)) {
        throw new Error('self instance is not a promise')
    }
    return Promise.resolve(self)
}

type Reaction = ((...args: any[]) => unknown) | null | undefined

const SYNCHRONOUS_AWAIT =
    'cannot await inside a synchronous call: run the script with doString, or make the function asynchronous with async(fn) in Lua or state.async(fn) in JS'
const UNSUPPORTED_AWAIT =
    'cannot await: this platform has no WebAssembly JSPI support (it needs Chrome 137, Firefox 153, Safari 27 or Node.js 25, or newer)'

class PromiseTypeExtension<T = unknown> extends TypeExtension<Promise<T>> {
    public constructor(state: LuaState, injectObject: boolean) {
        super(state, 'js_promise')

        // A Lua callback runs as a run of its own, so it can await like the async function it stands in for.
        const reaction = (callback: Reaction): Reaction => (state.isLuaFunction(callback) ? state.async(callback) : callback)

        this.deferMetatable(() => ({
            __index: {
                next: (self: unknown, onFulfilled: Reaction, onRejected: Reaction) =>
                    asPromise(self).then(reaction(onFulfilled), reaction(onRejected)),
                catch: (self: unknown, onRejected: Reaction) => asPromise(self).catch(reaction(onRejected)),
                finally: (self: unknown, onFinally: Reaction) => asPromise(self).finally(reaction(onFinally)),
                // Raw for the thread it is called on, where the settled value has to go.
                await: raw(((functionThread: Thread) => {
                    const self = asPromise(functionThread.getValue(1))
                    if (!state.module.stackCanSuspend) {
                        throw new Error(state.module.jspiSupported ? SYNCHRONOUS_AWAIT : UNSUPPORTED_AWAIT)
                    }
                    return this.suspend(functionThread, self)
                }) as unknown as LuaRawFunction),
            },
            __eq: (self: Promise<unknown>, other: Promise<unknown>) => self === other,
        }))

        if (injectObject) {
            state.set(
                'Promise',
                copy({
                    create: (callback: ConstructorParameters<PromiseConstructor>[0]) => new Promise(callback),
                    all: (promiseArray: any) => {
                        if (!Array.isArray(promiseArray)) {
                            throw new Error('argument must be an array of promises')
                        }

                        return Promise.all(promiseArray.map((potentialPromise) => Promise.resolve(potentialPromise)))
                    },
                    resolve: (value: any) => Promise.resolve(value),
                }),
            )
        }
    }

    public push(thread: Thread, promise: PromiseLike<unknown>): void {
        this.pushReference(thread, promise)
    }

    /**
     * Stashes the promise for the module's await hook; the returned sentinel makes the C trampoline
     * call that hook and suspend the wasm stack.
     */
    private suspend(thread: Thread, promise: Promise<unknown>): typeof SUSPEND {
        const module = this.state.module
        module.ensureAwaitHook()
        // From the run, not this thread, whose JS wrapper is often a fresh object without its limits.
        const run = module.activeRun!
        const { deadline, signal } = run.runLimits
        module.pendingSuspend = { run, thread, promise, signal, deadline }
        return SUSPEND
    }
}

export default function createTypeExtension(state: LuaState, injectObject: boolean): PromiseTypeExtension {
    return new PromiseTypeExtension(state, injectObject)
}
export type { PromiseTypeExtension }
