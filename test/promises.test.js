import { expect } from 'chai'
import { getLua, getState, tick } from './utils.js'
import { mock } from 'node:test'
import { LuaMultiReturn } from '../dist/index.js'

describe('Promises', () => {
    it('keeps undefined, returned or awaited, distinct from an empty return list', async () => {
        using state = await getState()
        state.set('nothing', () => undefined)
        state.set('none', () => LuaMultiReturn.of())
        state.set('pending', Promise.resolve(undefined))
        state.set('empty', Promise.resolve(LuaMultiReturn.of()))
        expect(
            await state.doString(`
            assert(select('#', nothing()) == 1)
            assert(nothing() == nil)
            assert(select('#', none()) == 0)
            assert(select('#', pending:await()) == 1)
            assert(pending:await() == nil)
            assert(select('#', empty:await()) == 0)
            return true
        `),
        ).to.equal(true)
    })

    it('use promise next should succeed', async () => {
        using state = await getState()
        const check = mock.fn()
        state.set('check', check)
        const promise = new Promise((resolve) => setTimeout(() => resolve(60), 5))
        state.set('promise', promise)

        const res = state.doString(`
            promise:next(check)
        `)

        expect(check.mock.calls.length).to.be.equal(0)
        await promise
        await res
        expect(check.mock.calls[0].arguments).to.be.eql([60])
    })

    it('chain promises with next should succeed', async () => {
        using state = await getState()
        const check = mock.fn()
        state.set('check', check)
        const promise = new Promise((resolve) => resolve(60))
        state.set('promise', promise)

        const res = state.doString(`
            promise:next(function(value)
                return value * 2
            end):next(check):next(check)
        `)

        await promise
        await tick()
        await res

        expect(check.mock.calls[0].arguments).to.be.eql([120])
        expect(check.mock.calls.length).to.be.equal(2)
    })

    it('call an async function should succeed', async () => {
        using state = await getState()
        state.set('asyncFunction', async () => Promise.resolve(60))
        const check = mock.fn()
        state.set('check', check)

        const res = state.doString(`
            asyncFunction():next(check)
        `)

        await tick()
        await res
        expect(check.mock.calls[0].arguments).to.be.eql([60])
    })

    it('return an async function should succeed', async () => {
        using state = await getState()
        state.set('asyncFunction', async () => Promise.resolve(60))

        const asyncFunction = await state.doString(`
            return asyncFunction
        `)
        const value = await asyncFunction()

        expect(value).to.be.equal(60)
    })

    it('return a chained promise should succeed', async () => {
        using state = await getState()
        state.set('asyncFunction', async () => Promise.resolve(60))

        const asyncFunction = await state.doString(`
            return asyncFunction():next(function(x) return x * 2 end)
        `)
        const value = await asyncFunction

        expect(value).to.be.equal(120)
    })

    it('await an promise inside coroutine should succeed', async () => {
        using state = await getState()
        const check = mock.fn()
        state.set('check', check)
        const promise = new Promise((resolve) => setTimeout(() => resolve(60), 5))
        state.set('promise', promise)

        const res = state.doString(`
            local co = coroutine.create(function()
                local value = promise:await()
                check(value)
            end)

            while coroutine.status(co) == "suspended" do
                local success, res = coroutine.resume(co)
                -- yield to allow promises to resolve
                -- this yields on the promise returned by the above
                coroutine.yield(res)
            end
        `)

        expect(check.mock.calls.length).to.be.equal(0)
        await promise
        await res
        expect(check.mock.calls[0].arguments).to.be.eql([60])
    })

    it('awaited coroutines should ignore resume until it resolves the promise', async () => {
        using state = await getState()
        const check = mock.fn()
        state.set('check', check)
        const promise = new Promise((resolve) => setTimeout(() => resolve(60), 5))
        state.set('promise', promise)

        const res = state.doString(`
            local co = coroutine.create(function()
                local value = promise:await()
                check(value)
            end)
            while coroutine.status(co) == "suspended" do
                coroutine.resume(co)
                -- yields for a tick
                coroutine.yield()
            end
        `)

        expect(check.mock.calls.length).to.be.equal(0)
        await promise
        await res
        expect(check.mock.calls[0].arguments).to.be.eql([60])
    })

    it('await a thread run with async calls should succeed', async () => {
        using state = await getState()
        state.set('sleep', (input) => new Promise((resolve) => setTimeout(resolve, input)))
        const asyncThread = state.newThread()

        asyncThread.loadString(`
            sleep(1):await()
            return 50
        `)

        const asyncFunctionPromise = asyncThread.run()
        expect(await asyncFunctionPromise).to.be.eql([50])
    })

    it('run thread with async calls and yields should succeed', async () => {
        using state = await getState()
        state.set('sleep', (input) => new Promise((resolve) => setTimeout(resolve, input)))
        const asyncThread = state.newThread()

        asyncThread.loadString(`
            coroutine.yield()
            sleep(1):await()
            coroutine.yield()
            return 50
        `)

        const asyncFunctionPromise = asyncThread.run()
        // Wait 1 tick for the initial yield
        await tick()
        expect(await asyncFunctionPromise).to.be.eql([50])
    })

    it('reject a promise should succeed', async () => {
        using state = await getState()
        state.set('throw', () => new Promise((_, reject) => reject(new Error('expected test error'))))
        const asyncThread = state.newThread()

        asyncThread.loadString(`
            throw():await()
            error("this should not be reached")
        `)

        await expect(asyncThread.run()).to.eventually.rejectedWith('expected test error')
    })

    it('pcall a promise await should succeed', async () => {
        using state = await getState()
        state.set('throw', () => new Promise((_, reject) => reject(new Error('expected test error'))))
        const asyncThread = state.newThread()

        asyncThread.loadString(`
            local succeed, err = pcall(function() throw():await() end)
            assert(tostring(err) == "expected test error")
            return succeed
        `)

        expect(await asyncThread.run()).to.be.eql([false])
    })

    it('catch a promise rejection should succeed', async () => {
        using state = await getState()
        const fulfilled = mock.fn()
        const rejected = mock.fn()
        state.set('handlers', { fulfilled, rejected })
        state.set('throw', new Promise((_, reject) => reject(new Error('expected test error'))))

        const res = state.doString(`
            throw:next(handlers.fulfilled, handlers.rejected):catch(function() end)
        `)

        await tick()
        await res
        expect(fulfilled.mock.calls.length).to.be.equal(0)
        expect(rejected.mock.calls.length).to.be.equal(1)
    })

    it('run with async callback', async () => {
        using state = await getState()
        const thread = state.newThread()

        state.set('asyncCallback', async (input) => {
            return Promise.resolve(input * 2)
        })

        thread.loadString(`
            local input = ...
            assert(type(input) == "number")
            assert(type(asyncCallback) == "function")
            local result1 = asyncCallback(input):await()
            local result2 = asyncCallback(result1):await()
            return result2
        `)

        thread.pushValue(3)
        const [finalValue] = await thread.run(1)

        expect(finalValue).to.be.equal(12)
    })

    it('promise creation from js', async () => {
        using state = await getState()
        const res = await state.doString(`
            local promise = Promise.create(function (resolve)
                resolve(10)
            end)
            local nested = promise:next(function (value)
                return Promise.create(function (resolve2)
                    resolve2(value * 2)
                end)
            end)
            return nested:await()
        `)
        expect(res).to.be.equal(20)
    })

    it('reject promise creation from js', async () => {
        using state = await getState()
        const res = await state.doString(`
            local rejection = Promise.create(function (resolve, reject)
                reject("expected rejection")
            end)
            return rejection:catch(function (err)
                return err
            end):await()
        `)
        expect(res).to.equal('expected rejection')
    })

    it('resolve multiple promises with promise.all', async () => {
        using state = await getState()
        state.set('sleep', (input) => new Promise((resolve) => setTimeout(resolve, input)))
        const resPromise = state.doString(`
            local promises = {}
            for i = 1, 10 do
                table.insert(promises, sleep(5):next(function ()
                    return i
                end))
            end
            return Promise.all(promises):await()
        `)
        const res = await resPromise

        expect(res).to.be.eql([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    })

    it('error in promise next catchable', async () => {
        using state = await getState()
        state.set('sleep', (input) => new Promise((resolve) => setTimeout(resolve, input)))
        const resPromise = state.doString(`
            return sleep(1):next(function ()
                error("sleep done")
            end):await()
        `)
        await expect(resPromise).eventually.to.be.rejectedWith('[string "..."]:3: sleep done')
    })

    it('should not be possible to await in synchronous run', async () => {
        using state = await getState()
        state.set('sleep', (input) => new Promise((resolve) => setTimeout(resolve, input)))

        expect(() => {
            state.doStringSync(`sleep(5):await()`)
        }).to.throw('cannot await')
    })

    it('an await abandoned mid flight should not leak a function table slot', async function () {
        // Building the trampolines the probe needs is what makes this slow, not the Lua work.
        this.timeout(30000)
        const lua = await getLua()
        // The table object itself is not exported, so its length is probed instead: Emscripten
        // reuses freed slots before growing the table, so a batch bigger than any plausible
        // freelist exhausts that and the highest index handed out tracks the real length.
        const tableHighWater = () => {
            const pointers = []
            for (let i = 0; i < 200; i++) {
                pointers.push(lua.module.addFunction(() => 0, 'ii'))
            }
            const max = Math.max(...pointers)
            for (const pointer of pointers) {
                lua.module.removeFunction(pointer)
            }
            return max
        }

        const runAbandonedAwait = async () => {
            using state = lua.createState({ inject: true })
            state.set('slow', () => new Promise((resolve) => setTimeout(resolve, 50)))
            await expect(state.doString('slow():await()', { timeout: 5 })).eventually.to.be.rejectedWith('timeout')
        }

        // Once first, so nothing the first state builds is counted as growth.
        await runAbandonedAwait()
        const before = tableHighWater()
        for (let i = 0; i < 10; i++) {
            await runAbandonedAwait()
        }

        expect(tableHighWater()).to.equal(before)
    })

    it('several coroutines awaiting at once should each get their own result', async () => {
        using state = await getState()
        state.set('sleep', (ms) => new Promise((resolve) => setTimeout(() => resolve(ms), ms)))

        // Resumed in the opposite order to the one they settle in, so a continuation that mixed up
        // which thread it belonged to would show up here.
        const res = await state.doString(`
            local threads, results = {}, {}
            for i = 1, 5 do
                threads[i] = coroutine.create(function()
                    return sleep((6 - i) * 5):await()
                end)
            end
            local done = 0
            while done < 5 do
                -- Hand control back to JS so the timers behind the promises can fire.
                coroutine.yield()
                for i = 1, 5 do
                    if coroutine.status(threads[i]) == 'suspended' then
                        local ok, value = coroutine.resume(threads[i])
                        if not ok then error(value) end
                        if coroutine.status(threads[i]) == 'dead' then
                            done = done + 1
                            results[i] = value
                        end
                    end
                end
            end
            return table.concat(results, ',')
        `)

        expect(res).to.equal('25,20,15,10,5')
    })
})
