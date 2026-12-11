import type Thread from './thread.js'
import { type LuaInterruptError, LuaAbortError, LuaTimeoutError } from './types.js'

// MessageChannel because browsers clamp nested setTimeout to 4ms but not message posts.
const macrotask: (task: () => void) => void = (() => {
    if (typeof setImmediate === 'function') {
        return (task: () => void) => void setImmediate(task)
    }
    if (typeof MessageChannel === 'function') {
        const channel = new MessageChannel()
        const queue: Array<() => void> = []
        channel.port1.onmessage = () => queue.shift()?.()
        return (task: () => void) => {
            queue.push(task)
            channel.port2.postMessage(null)
        }
    }
    return (task: () => void) => void setTimeout(task, 0)
})()

/** JSPI is what lets an `:await()` suspend the wasm stack. */
export const canSuspend = (): boolean => typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function'

/** A promise that knows whether anything has asked for its outcome. */
class ObservedPromise extends Promise<unknown> {
    // Derived promises are plain ones, with nobody to report to.
    public static override get [Symbol.species](): PromiseConstructor {
        return Promise
    }

    public observed = false

    public override then<A, B>(
        onFulfilled?: ((value: unknown) => A | PromiseLike<A>) | null,
        onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
    ): Promise<A | B> {
        this.observed = true
        return super.then(onFulfilled, onRejected)
    }
}

/**
 * Mirrors `run`, handing its failure to `report` instead when nothing awaited it, so it never
 * becomes an unhandled rejection (which ends a Node process).
 */
export function reportIfUnobserved(run: Promise<unknown>, report: (error: unknown) => void): Promise<unknown> {
    const promise = new ObservedPromise((resolve, reject) => void run.then(resolve, reject))
    // Through the prototype: the promise's own `then` would count this as somebody waiting.
    void Promise.prototype.then.call(promise, undefined, async (error: unknown) => {
        // Whoever got the promise has until the event loop turns to start waiting on it.
        await yieldToEventLoop()
        if (!promise.observed) {
            report(error)
        }
    })
    return promise
}

// A macrotask, not a microtask, so timers (setTimeout based sleeps) also get a turn before Lua resumes.
export const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => macrotask(resolve))

export function limitError(signal: AbortSignal | undefined, deadline: number | undefined): LuaInterruptError | undefined {
    if (signal?.aborted) {
        return new LuaAbortError('thread aborted')
    }
    if (deadline !== undefined && Date.now() >= deadline) {
        return new LuaTimeoutError('thread timeout exceeded')
    }
    return undefined
}

export type SettleOutcome =
    | { status: 'fulfilled'; value: unknown }
    | { status: 'rejected'; error: unknown }
    | { status: 'interrupted'; error: LuaInterruptError }

/** What an `:await()` stashes for the C trampoline's await hook to suspend on. */
export interface PendingSuspend {
    run: Thread
    thread: Thread
    promise: PromiseLike<unknown>
    signal: AbortSignal | undefined
    deadline: number | undefined
}

export function settleOrInterrupt(promise: unknown, signal: AbortSignal | undefined, deadline: number | undefined): Promise<SettleOutcome> {
    const settled: Promise<SettleOutcome> = Promise.resolve(promise).then(
        (value) => ({ status: 'fulfilled', value }),
        (error) => ({ status: 'rejected', error }),
    )
    if (signal === undefined && deadline === undefined) {
        return settled
    }

    return new Promise<SettleOutcome>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (outcome: SettleOutcome): void => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', check)
            resolve(outcome)
        }
        // Re-armed until the deadline passes: timers can fire early, and Node turns delays above
        // 2^31-1 into 1ms.
        const check = (): void => {
            const error = limitError(signal, deadline)
            if (error) {
                finish({ status: 'interrupted', error })
            } else if (deadline !== undefined) {
                timer = setTimeout(check, Math.min(0x7fffffff, deadline - Date.now()))
            }
        }
        signal?.addEventListener('abort', check, { once: true })
        check()
        void settled.then(finish)
    })
}

/**
 * Returned by a JS function to ask the C trampoline to suspend the wasm stack. The function
 * extension turns it into the -1 the trampoline reads.
 */
export const SUSPEND: unique symbol = Symbol('wasmoon.suspend')
