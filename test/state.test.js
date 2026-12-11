import { EventEmitter } from 'events'
import { LuaError, LuaReturn, LuaThread, LuaType, copy, opaque, proxy, raw } from '../dist/index.js'
import { expect } from 'chai'
import { getState, getLua } from './utils.js'
import { setTimeout } from 'node:timers/promises'
import { mock } from 'node:test'

class TestClass {
    static hello() {
        return 'world'
    }

    constructor(name) {
        this.name = name
    }

    getName() {
        return this.name
    }
}

describe('State', () => {
    let intervals = []
    const setIntervalSafe = (callback, interval) => {
        const handle = setInterval(() => callback(), interval)
        intervals.push(handle)
        return () => clearInterval(handle)
    }

    afterEach(() => {
        for (const interval of intervals) {
            clearInterval(interval)
        }
        intervals = []
    })

    it('receive lua table on JS function should succeed', async () => {
        using state = await getState()
        state.set('stringify', (table) => {
            return JSON.stringify(table)
        })

        await state.doString('value = stringify({ test = 1 })')

        expect(state.get('value')).to.be.equal(JSON.stringify({ test: 1 }))
    })

    it('get a global table inside a JS function called by lua should succeed', async () => {
        using state = await getState()
        state.set('t', { test: 1 })
        state.set('test', () => {
            return state.get('t')
        })

        const value = await state.doString('return test(2)')

        expect(value).to.be.eql({ test: 1 })
    })

    it('receive JS object on lua should succeed', async () => {
        using state = await getState()

        state.set('test', () => {
            return {
                aaaa: 1,
                bbb: 'hey',
                test() {
                    return 22
                },
            }
        })
        const value = await state.doString('return test().test()')

        expect(value).to.be.equal(22)
    })

    it('receive JS object with circular references on lua should succeed', async () => {
        using state = await getState()
        const obj = {
            hello: 'world',
        }
        obj.self = obj
        state.set('obj', obj)

        const value = await state.doString('return obj.self.self.self.hello')

        expect(value).to.be.equal('world')
    })

    it('receive Lua object with circular references on JS should succeed', async () => {
        using state = await getState()
        const value = await state.doString(`
            local obj1 = {
                hello = 'world',
            }
            obj1.self = obj1
            local obj2 = {
                5,
                hello = 'everybody',
                array = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10},
                fn = function()
                    return 'hello'
                end
            }
            obj2.self = obj2
            return { obj1 = obj1, obj2 }
        `)

        const obj = {
            obj1: {
                hello: 'world',
            },
            1: {
                1: 5,
                hello: 'everybody',
                array: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
                // Emulate the lua function
                fn: value[1].fn,
            },
        }
        obj.obj1.self = obj.obj1
        obj[1].self = obj[1]
        expect(value).to.deep.eql(obj)
    })

    it('receive lua array with circular references on JS should succeed', async () => {
        using state = await getState()
        const value = await state.doString(`
            obj = {
                "hello",
                "world"
            }
            table.insert(obj, obj)
            return obj
        `)

        const arr = ['hello', 'world']
        arr.push(arr)
        expect(value).to.be.eql(arr)
    })

    it('only a lua sequence becomes a JS array', async () => {
        using state = await getState()
        const value = await state.doString(`
            return {
                sequence = { 10, 20, 30 },
                float_keys = { [1.0] = 'a', [2.0] = 'b' },
                hole = { [2] = 'b' },
                string_keys = { ['1'] = 'a', ['2'] = 'b' },
                mixed = { 'a', 'b', name = 'c' },
                numeric_string = { 'a', 'b', ['3'] = 'c' },
                fractional = { 'a', [1.5] = 'b' },
                zero = { 'a', [0] = 'b' },
                negative = { 'a', [-1] = 'b' },
                empty = {},
            }
        `)

        expect(value).to.be.eql({
            sequence: [10, 20, 30],
            float_keys: ['a', 'b'],
            hole: { 2: 'b' },
            string_keys: { 1: 'a', 2: 'b' },
            mixed: { 1: 'a', 2: 'b', name: 'c' },
            numeric_string: { 1: 'a', 2: 'b', 3: 'c' },
            fractional: { 1: 'a', 1.5: 'b' },
            zero: { 0: 'b', 1: 'a' },
            negative: { '1': 'a', '-1': 'b' },
            empty: {},
        })
        expect(Array.isArray(value.string_keys)).to.be.false
        expect(Array.isArray(value.empty)).to.be.false
    })

    it('receive JS object with multiple circular references on lua should succeed', async () => {
        using state = await getState()
        const obj1 = {
            hello: 'world',
        }
        obj1.self = obj1
        const obj2 = {
            hello: 'everybody',
        }
        obj2.self = obj2
        state.set('obj', { obj1, obj2 })

        await state.doString(`
            assert(obj.obj1.self.self.hello == "world")
            assert(obj.obj2.self.self.hello == "everybody")
        `)
    })

    it('receive JS object with null prototype on lua should succeed', async () => {
        using state = await getState()
        const obj = Object.create(null)
        obj.hello = 'world'
        state.set('obj', obj)

        const value = await state.doString(`return obj.hello`)

        expect(value).to.be.equal('world')
    })

    it('inherited properties should not be copied into the lua table', async () => {
        using state = await getState({ objects: 'copy' })
        const obj = Object.create({ inherited: 'yes' })
        obj.own = 'mine'
        state.set('t', obj)

        const keys = await state.doString(`
            local out = {}
            for key in pairs(t) do out[#out + 1] = key end
            table.sort(out)
            return table.concat(out, ',')
        `)

        expect(keys).to.be.equal('own')
    })

    it('pairs over a proxied array should yield 1-based numeric keys', async () => {
        using state = await getState()
        state.set('arr', ['a', 'b', 'c'])

        const out = await state.doString(`
            local out = {}
            for key, value in pairs(arr) do out[#out + 1] = type(key) .. ':' .. tostring(key) .. '=' .. value end
            return table.concat(out, ',')
        `)

        expect(out).to.be.equal('number:1=a,number:2=b,number:3=c')
    })

    it('pairs over a proxied object should yield only own enumerable keys', async () => {
        using state = await getState()
        const obj = Object.create({ inherited: 'yes' })
        obj.own = 'mine'
        Object.defineProperty(obj, 'hidden', { value: 1, enumerable: false })
        state.set('obj', obj)

        const out = await state.doString(`
            local out = {}
            for key, value in pairs(obj) do out[#out + 1] = key .. '=' .. value end
            return table.concat(out, ',')
        `)

        expect(out).to.be.equal('own=mine')
    })

    it('non enumerable properties should not be copied into the lua table', async () => {
        using state = await getState({ objects: 'copy' })
        const obj = { own: 'mine' }
        Object.defineProperty(obj, 'hidden', { value: 1, enumerable: false })
        state.set('t', obj)

        expect(await state.doString('return t.hidden == nil')).to.be.true
        expect(await state.doString('return t.own')).to.be.equal('mine')
    })

    it('nested arrays and objects should be copied into the lua table', async () => {
        using state = await getState({ objects: 'copy' })
        state.set('t', { list: [10, 20, 30], nested: { deep: [{ value: 5 }] } })

        expect(await state.doString('return #t.list')).to.be.equal(3)
        expect(await state.doString('return t.list[1]')).to.be.equal(10)
        expect(await state.doString('return t.nested.deep[1].value')).to.be.equal(5)
    })

    it('a lua syntax error should throw on JS', async () => {
        using state = await getState()

        await expect(state.doString(`x -`)).to.eventually.be.rejectedWith(/syntax error near/)
    })

    it('call a lua function from JS should succeed', async () => {
        using state = await getState()

        await state.doString(`function sum(x, y) return x + y end`)
        const sum = state.get('sum')

        expect(sum(10, 50)).to.be.equal(60)
    })

    it('scheduled lua calls should succeed', async () => {
        using state = await getState()
        state.set('setInterval', setIntervalSafe)

        await state.doString(`
            test = ""
            done = false
            local stop
            stop = setInterval(function()
                test = test .. "i"
                if #test >= 5 then
                    stop()
                    done = true
                end
            end, 1)
        `)

        const deadline = Date.now() + 1000
        while (!state.get('done')) {
            if (Date.now() > deadline) {
                throw new Error('timed out waiting for scheduled lua calls')
            }
            await setTimeout(5)
        }

        expect(state.get('test')).to.be.equal('iiiii')
    })

    it('calling a lua function after close should throw', async () => {
        using state = await getState()

        const callback = await state.doString(`
            test = 0
            return function()
                test = test + 1
            end
        `)
        state.close()

        expect(() => callback()).to.throw('cannot call a Lua function after its state has been closed')
    })

    it('call lua function from JS passing an array argument should succeed', async () => {
        using state = await getState()

        const sum = await state.doString(`
            return function(arr)
                local sum = 0
                for k, v in ipairs(arr) do
                    sum = sum + v
                end
                return sum
            end
        `)

        expect(sum([10, 50, 25])).to.be.equal(85)
    })

    it('call a global function with multiple returns should succeed', async () => {
        using state = await getState()

        await state.doString(`
            function f(x,y)
                return 1,x,y,"Hello World",{},function() end
            end
        `)

        const returns = state.call('f', 10, 25)
        expect(returns).to.have.length(6)
        expect(returns.slice(0, -1)).to.eql([1, 10, 25, 'Hello World', {}])
        expect(returns.at(-1)).to.be.a('function')
    })

    it('call a global function that raises should throw instead of panicking', async () => {
        using state = await getState()
        state.doStringSync('function boom() error("kaboom") end')

        expect(() => state.call('boom')).to.throw('kaboom')
        expect(state.isClosed()).to.be.equal(false)
        expect(state.doStringSync('return 1 + 1')).to.be.equal(2)
    })

    it('get a lua thread should succeed', async () => {
        using state = await getState()

        const thread = await state.doString(`
            return coroutine.create(function()
                print("hey")
            end)
        `)

        expect(thread).to.be.instanceOf(LuaThread)
        expect(thread).to.not.be.equal(0)
    })

    it('a JS error should pause lua execution', async () => {
        using state = await getState()
        const check = mock.fn()
        state.set('check', check)
        state.set('throw', () => {
            throw new Error('expected error')
        })

        await expect(
            state.doString(`
                throw()
                check()
            `),
        ).eventually.to.be.rejected
        expect(check.mock.calls).to.have.length(0)
    })

    it('catch a JS error with pcall should succeed', async () => {
        using state = await getState()
        const check = mock.fn()
        state.set('check', check)
        state.set('throw', () => {
            throw new Error('expected error')
        })

        await state.doString(`
            local success, err = pcall(throw)
            assert(success == false)
            assert(tostring(err) == "expected error")
            check()
        `)

        expect(check.mock.calls).to.have.length(1)
    })

    it('call a JS function in a different thread should succeed', async () => {
        using state = await getState()
        const sum = mock.fn((x, y) => x + y)
        state.set('sum', sum)

        await state.doString(`
            coroutine.resume(coroutine.create(function()
                sum(10, 20)
            end))
        `)

        expect(sum.mock.calls).to.have.length(1)
        expect(sum.mock.calls[0].arguments).to.be.eql([10, 20])
    })

    it('get callable table as function should succeed', async () => {
        using state = await getState()
        await state.doString(`
        _G['sum'] = setmetatable({}, {
            __call = function(self, x, y)
                return x + y
            end
        })
    `)

        state.module.lua_getglobal(state.address, 'sum')
        const sum = state.getValue(-1, LuaType.Function)

        expect(sum(10, 30)).to.be.equal(40)
    })

    it('lua_resume with yield succeeds', async () => {
        using state = await getState()
        const thread = state.newThread()
        thread.loadString(`
        local yieldRes = coroutine.yield(10)
        return yieldRes
    `)

        const resumeResult = thread.resume(0)
        expect(resumeResult.result).to.be.equal(LuaReturn.Yield)
        expect(resumeResult.resultCount).to.be.equal(1)

        const yieldValue = thread.getValue(-1)
        expect(yieldValue).to.be.equal(10)

        thread.pop(resumeResult.resultCount)
        thread.pushValue(yieldValue * 2)

        const finalResumeResult = thread.resume(1)
        expect(finalResumeResult.result).to.be.equal(LuaReturn.Ok)
        expect(finalResumeResult.resultCount).to.be.equal(1)

        const finalValue = thread.getValue(-1)
        expect(finalValue).to.be.equal(20)
    })

    it('get memory with allocation tracing should succeeds', async () => {
        using state = await getState({ memory: { trace: true } })
        expect(state.memory.used).to.be.greaterThan(0)
    })

    it('get memory should return correct', async () => {
        using state = await getState({ memory: { trace: true } })

        const totalMemory = await state.doString(`
        collectgarbage()
        local x = 10
        local batata = { dawdwa = 1 }
        return collectgarbage('count') * 1024
    `)

        expect(state.memory.used).to.be.equal(totalMemory)
    })

    it('memory is undefined without tracing', async () => {
        using state = await getState()

        expect(state.memory).to.be.undefined
    })

    it('gc.count and gc.collect agree with collectgarbage', async () => {
        using state = await getState()
        state.gc.stop()
        const counts = []
        state.set('record', () => counts.push(state.gc.count()))
        const luaCount = await state.doString(`
            local t = {}
            for i = 1, 10000 do t[i] = { i } end
            record()
            local count = collectgarbage('count') * 1024
            record()
            return count
        `)
        expect(counts[1]).to.be.equal(luaCount)

        state.gc.collect()
        expect(state.gc.count()).to.be.lessThan(luaCount)
    })

    it('gc.stop and gc.restart toggle automatic collection', async () => {
        using state = await getState()
        expect(state.gc.isRunning()).to.be.true

        state.gc.stop()
        expect(state.gc.isRunning()).to.be.false
        expect(await state.doString(`return collectgarbage('isrunning')`)).to.be.false

        state.gc.restart()
        expect(state.gc.isRunning()).to.be.true
    })

    it('gc.step reports the end of a cycle', async () => {
        using state = await getState()
        state.gc.stop()
        let finished = false
        for (let i = 0; i < 100 && !finished; i++) {
            finished = state.gc.step(1 << 20)
        }
        expect(finished).to.be.true
        expect(() => state.gc.step(-1)).to.throw(RangeError)
    })

    it('gc mode switches between the collectors', async () => {
        using state = await getState()
        expect(state.gc.getMode()).to.be.equal('incremental')

        expect(state.gc.setMode('generational')).to.be.equal('incremental')
        expect(state.gc.getMode()).to.be.equal('generational')
        expect(await state.doString(`return collectgarbage('incremental')`)).to.be.equal('generational')
        expect(state.gc.getMode()).to.be.equal('incremental')

        expect(() => state.gc.setMode('nope')).to.throw(TypeError)
    })

    it('gc.param reads and sets every tunable', async () => {
        using state = await getState()
        for (const name of ['minormul', 'majorminor', 'minormajor', 'pause', 'stepmul', 'stepsize']) {
            const initial = state.gc.param(name)
            expect(initial, name).to.be.greaterThan(0)
            expect(await state.doString(`return collectgarbage('param', '${name}')`), name).to.be.equal(initial)

            expect(state.gc.param(name, 400), name).to.be.equal(initial)
            expect(state.gc.param(name), name).to.be.equal(400)
            expect(await state.doString(`return collectgarbage('param', '${name}')`), name).to.be.equal(400)
        }

        expect(() => state.gc.param('bogus')).to.throw(TypeError)
        expect(() => state.gc.param('pause', -1)).to.throw(RangeError)
        expect(() => state.gc.param('pause', 1.5)).to.throw(RangeError)
    })

    it('gc options apply at state creation', async () => {
        using state = await getState({ gc: { mode: 'generational', params: { pause: 200, stepmul: 400 } } })
        expect(state.gc.getMode()).to.be.equal('generational')
        expect(state.gc.param('pause')).to.be.equal(200)
        expect(state.gc.param('stepmul')).to.be.equal(400)
    })

    it('gc refuses to run from inside a finalizer', async () => {
        using state = await getState()
        state.set('collectFromJs', () => state.gc.collect())
        const message = await state.doString(`
            local message
            setmetatable({}, { __gc = function()
                local ok, err = pcall(collectFromJs)
                message = tostring(err)
            end })
            collectgarbage()
            return message
        `)
        expect(message).to.contain('inside a finalizer')
    })

    it('gc throws on a closed state', async () => {
        const state = await getState()
        state.close()
        expect(() => state.gc.collect()).to.throw('the Lua state is closed')
    })

    it('limit memory use causes program loading failure succeeds', async () => {
        using state = await getState({ memory: { trace: true } })
        state.memory.max = state.memory.used
        expect(() => {
            state.loadString(`
            local a = 10
            local b = 20
            return a + b
        `)
        }).to.throw('not enough memory')

        // Remove the limit and retry
        state.memory.max = undefined
        state.loadString(`
        local a = 10
        local b = 20
        return a + b
    `)
    })

    it('limit memory use causes program runtime failure succeeds', async () => {
        using state = await getState({ memory: { trace: true } })
        state.loadString(`
        local tab = {}
        for i = 1, 50, 1 do
            tab[i] = i
        end
    `)
        state.memory.max = state.memory.used

        await expect(state.run()).to.eventually.be.rejectedWith('not enough memory')
    })

    it('table supported circular dependencies', async () => {
        using state = await getState()

        const a = { name: 'a' }
        const b = { name: 'b' }
        b.a = a
        a.b = b

        state.pushValue(a)
        const res = state.getValue(-1)

        expect(res.b.a).to.be.eql(res)
    })

    it('wrap a js object (with metatable)', async () => {
        using state = await getState()
        state.set('TestClass', {
            create: (name) => {
                return copy(
                    {
                        instance: opaque(new TestClass(name)),
                    },
                    {
                        metatable: {
                            __name: 'js_TestClass',
                            __index: (self, key) => {
                                if (key === 'name') {
                                    return self.instance.getName()
                                }
                                return null
                            },
                        },
                    },
                )
            },
        })

        const res = await state.doString(`
        local instance = TestClass.create("demo name")
        return instance.name
    `)
        expect(res).to.be.equal('demo name')
    })

    it('wrap a js object using proxy', async () => {
        using state = await getState()
        state.set('TestClass', {
            create: (name) => new TestClass(name),
        })
        const res = await state.doString(`
        local instance = TestClass.create("demo name 2")
        return instance:getName()
    `)
        expect(res).to.be.equal('demo name 2')
    })

    it('a function is a function, whatever it looks like', async () => {
        using state = await getState()
        function Legacy(name) {
            this.name = name
        }
        Legacy.prototype.getName = function () {
            return this.name
        }
        state.set('TestClass', TestClass)
        state.set('Legacy', Legacy)

        expect(await state.doString('return type(TestClass) .. "," .. type(Legacy)')).to.be.equal('function,function')
        // A plain call stays a plain call, with the error JS gives for it.
        await expect(state.doString('return TestClass("name")')).to.eventually.be.rejectedWith(
            "Class constructor TestClass cannot be invoked without 'new'",
        )
        await expect(state.doString('return Legacy("legacy name")')).to.eventually.be.rejectedWith('Cannot set properties of undefined')
        await expect(state.doString('return TestClass.hello()')).to.eventually.be.rejectedWith('attempt to index a function value')
    })

    it('a proxied class is indexable, and constructs through new', async () => {
        using state = await getState()
        state.set('TestClass', proxy(TestClass))

        const res = await state.doString(`
        local instance = TestClass.new("demo name 3")
        return instance:getName() .. " " .. TestClass.hello()
    `)
        expect(res).to.be.equal('demo name 3 world')
        expect(await state.doString('return TestClass.new == TestClass.new')).to.be.equal(true)
        expect(state.get('TestClass')).to.be.equal(TestClass)
    })

    it('a proxied class with no methods still constructs', async () => {
        using state = await getState()
        class Empty {}
        state.set('Empty', proxy(Empty))

        expect(await state.doString('return Empty.new()')).to.be.an.instanceOf(Empty)
    })

    it('a proxied function-style class is indexable, constructs through new, and is otherwise called', async () => {
        using state = await getState()
        function Legacy(name) {
            this.name = name
        }
        Legacy.prototype.getName = function () {
            return this.name
        }
        Legacy.create = (name) => new Legacy(name)
        state.set('Legacy', proxy(Legacy))

        // Statics are reachable through the proxy.
        expect(await state.doString('return Legacy.create("legacy name"):getName()')).to.be.equal('legacy name')
        expect(await state.doString('return Legacy.new("made new"):getName()')).to.be.equal('made new')
        // A plain call stays a plain call: strict-mode `this` is undefined, as it would be in JS.
        await expect(state.doString('return Legacy("legacy name")')).to.eventually.be.rejectedWith('Cannot set properties of undefined')
    })

    it('a member named new is the member, not the constructor', async () => {
        using state = await getState()
        const factory = () => 'called'
        factory.new = () => 'its own new'
        state.set('factory', proxy(factory))

        expect(await state.doString('return factory.new()')).to.be.equal('its own new')
    })

    it('a proxied Date constructs through new and is a function when called', async () => {
        using state = await getState()
        state.set('Date', proxy(Date))

        expect(await state.doString('return Date.new()')).to.be.an.instanceOf(Date)
        expect(await state.doString('return Date.new(0):getTime()')).to.be.equal(0)
        expect(await state.doString('return Date.UTC(2020, 0, 1)')).to.be.equal(1577836800000)
        expect(await state.doString('return Date()')).to.be.a('string')
    })

    it('builtins that must not be constructed are called', async () => {
        using state = await getState()
        state.set('String', String)
        state.set('BigInt', BigInt)

        expect(await state.doString('return String(5)')).to.be.equal('5')
        // A BigInt round-trips through Lua as an integer; the point is that the call did not throw.
        expect(await state.doString('return BigInt(5)')).to.be.equal(5)
    })

    it('a proxied builtin function-style class is indexable and constructible', async () => {
        using state = await getState()
        state.set('Buffer', proxy(Buffer))

        expect(await state.doString('return Buffer.from("abc"):toString("hex")')).to.be.equal('616263')
        expect(await state.doString('return Buffer.alloc(2).length')).to.be.equal(2)
    })

    it('a plain function is called, not constructed', async () => {
        using state = await getState()
        function add(a, b) {
            return a + b
        }
        state.set('add', add)
        state.set('addArrow', (a, b) => a + b)
        state.set('addProxied', proxy(add))

        expect(await state.doString('return add(1, 2)')).to.be.equal(3)
        expect(await state.doString('return addArrow(1, 2)')).to.be.equal(3)
        expect(await state.doString('return addProxied(1, 2)')).to.be.equal(3)
    })

    it('wrap a js object using proxy and apply metatable in lua', async () => {
        using state = await getState()
        state.set('TestClass', {
            create: (name) => new TestClass(name),
        })
        const res = await state.doString(`
        local instance = TestClass.create("demo name 2")

        -- Based in the simple lua classes tutotial
        local Wrapped = {}
        Wrapped.__index = Wrapped

        function Wrapped:create(name)
            local wrapped = {}
            wrapped.instance = TestClass.create(name)
            setmetatable(wrapped, Wrapped)
            return wrapped
        end

        function Wrapped:getName()
            return "wrapped: "..self.instance:getName()
        end

        local wr = Wrapped:create("demo")
        return wr:getName()
    `)
        expect(res).to.be.equal('wrapped: demo')
    })

    it('a defined class found on a proxied object is that class', async () => {
        using state = await getState()
        state.defineClass(TestClass)
        state.set('obj', { TestClass })

        expect(await state.doString('return obj.TestClass')).to.be.equal(TestClass)
        expect(await state.doString('return obj.TestClass("nested"):getName()')).to.be.equal('nested')
    })

    it('a proxied class found on a proxied object is that class', async () => {
        using state = await getState()
        state.set('obj', { TestClass: proxy(TestClass) })

        expect(await state.doString('return obj.TestClass')).to.be.equal(TestClass)
        expect(await state.doString('return obj.TestClass.new("nested"):getName()')).to.be.equal('nested')
    })

    it('a function found on a proxied object is a proxy of it, called on that object', async () => {
        using state = await getState()
        const counter = {
            n: 0,
            add(by) {
                this.n += by
                return this.n
            },
        }
        state.set('page', { Date, String, counter })

        expect(await state.doString('return type(page.Date)')).to.be.equal('function')
        expect(await state.doString('return page.Date.UTC(2020, 0, 1)')).to.be.equal(1577836800000)
        expect(await state.doString('return page.Date.new(0):getTime()')).to.be.equal(0)
        expect(await state.doString('return page.Date')).to.be.equal(Date)

        expect(await state.doString('return page.counter:add(1)')).to.be.equal(1)
        expect(await state.doString('return page.counter.add(2)')).to.be.equal(3)
        expect(await state.doString('local add = page.counter.add return add(page.counter, 3)')).to.be.equal(6)
        expect(await state.doString('return page.counter.add == page.counter.add')).to.be.equal(true)
        expect(await state.doString('return page.counter.add')).to.be.equal(counter.add)
        // Still a function to everything in Lua that wants one.
        expect(await state.doString('return (string.gsub("a", "a", page.String))')).to.be.equal('a')
        expect(await state.doString('return coroutine.wrap(page.counter.add)(4)')).to.be.equal(10)
    })

    it('a function that is not a proxied method still cannot be indexed', async () => {
        using state = await getState()
        state.set('page', { Date })
        state.set('fn', () => 1)

        expect(await state.doString('return page.Date.UTC(2020, 0, 1)')).to.be.equal(1577836800000)
        await expect(state.doString('return fn.x')).to.eventually.be.rejectedWith(/:1: attempt to index a function value$/)
        await expect(state.doString('return print.x')).to.eventually.be.rejectedWith(/:1: attempt to index a function value$/)
        await expect(state.doString('print.x = 1')).to.eventually.be.rejectedWith(/:1: attempt to index a function value$/)
        expect(await state.doString('return getmetatable(print)')).to.be.equal('protected metatable')
    })

    it('a number indexes an array from 1 and any other object by the property it names', async () => {
        using state = await getState()
        state.set('arr', ['a', 'b'])
        state.set('obj', { 0: 'zero', 1: 'one' })

        expect(await state.doString('return arr[1] .. arr[2]')).to.be.equal('ab')
        expect(await state.doString('return obj[0] .. obj[1]')).to.be.equal('zeroone')
        await state.doString('arr[3] = "c" obj[2] = "two"')
        expect(state.get('arr')).to.be.eql(['a', 'b', 'c'])
        expect(state.get('obj')[2]).to.be.equal('two')
    })

    it('timeout blocking lua program', async () => {
        using state = await getState()
        state.loadString(`
            local i = 0
            while true do i = i + 1 end
        `)

        await expect(state.run(0, { timeout: 5 })).eventually.to.be.rejectedWith('thread timeout exceeded')
    })

    it('the timeout of a run should replace the one of the state', async function () {
        this.timeout(30_000)
        using state = await getState({ limits: { timeout: 20 } })
        const thread = state.newThread()
        thread.loadString('local x = 0 for i = 1, 20000000 do x = x + 1 end return x')

        expect((await thread.run(0, { timeout: 20_000 }))[0]).to.be.equal(20000000)
    })

    it('a timeout of Infinity should lift the one of the state', async function () {
        this.timeout(30_000)
        using state = await getState({ limits: { timeout: 10 } })
        const thread = state.newThread()
        thread.loadString('local x = 0 for i = 1, 5000000 do x = x + 1 end return 7')

        expect((await thread.run(0, { timeout: Infinity }))[0]).to.be.equal(7)
        expect(state.module.lua_gethook(thread.address)).to.be.equal(0)
    })

    it('overwrite lib function', async () => {
        using state = await getState()

        let output = ''
        state.getTable('_G', (index) => {
            state.setField(index, 'print', (val) => {
                // Not a proper print implementation.
                output += `${val}\n`
            })
        })

        await state.doString(`
        print("hello")
        print("world")
    `)

        expect(output).to.be.equal('hello\nworld\n')
    })

    it('inject a userdata with a metatable should succeed', async () => {
        using state = await getState()
        const obj = copy(
            {},
            {
                metatable: { __index: (_, k) => `Hello ${k}!` },
            },
        )
        state.set('obj', obj)

        const res = await state.doString('return obj.World')

        expect(res).to.be.equal('Hello World!')
    })

    it('a userdata should be collected', async () => {
        using state = await getState()
        const obj = {}
        state.set('obj', obj)
        const refIndex = state.module.getLastRefIndex()
        const oldRef = state.module.getRef(refIndex)

        await state.doString(`
        local weaktable = {}
        setmetatable(weaktable, { __mode = "v" })
        table.insert(weaktable, obj)
        obj = nil
        collectgarbage()
        assert(next(weaktable) == nil)
    `)

        expect(oldRef).to.be.equal(obj)
        const newRef = state.module.getRef(refIndex)
        expect(newRef).to.be.equal(undefined)
    })

    it('environment variables should be set', async () => {
        const lua = await getLua({ env: { TEST: 'true' } })
        const state = lua.createState()

        const testEnvVar = await state.doString(`return os.getenv('TEST')`)

        expect(testEnvVar).to.be.equal('true')
    })

    it('static methods should be callable on classes', async () => {
        using state = await getState()
        state.defineClass(TestClass)
        state.set('TestClass', TestClass)

        const testHello = await state.doString(`return TestClass.hello()`)

        expect(testHello).to.be.equal('world')
    })

    it('should be possible to access function properties', async () => {
        using state = await getState()
        const testFunction = () => undefined
        testFunction.hello = 'world'
        state.set('TestFunction', proxy(testFunction))

        const testHello = await state.doString(`return TestFunction.hello`)

        expect(testHello).to.be.equal('world')
    })

    it('throw error includes stack trace', async () => {
        using state = await getState()
        try {
            await state.doString(`
            local function a()
                error("function a threw error")
            end
            local function b() a() end
            local function c() b() end
            c()
        `)
            throw new Error('should not be reached')
        } catch (err) {
            expect(err.message).to.includes('[string "..."]:3: function a threw error')
            expect(err.message).to.not.includes('stack traceback:')
            expect(err.luaMessage).to.be.equal(err.message)
            expect(err.traceback).to.includes('stack traceback:')
            expect(err.traceback).to.includes(`[string "..."]:3: in upvalue 'a'`)
            expect(err.traceback).to.includes(`[string "..."]:5: in upvalue 'b'`)
            expect(err.traceback).to.includes(`[string "..."]:6: in local 'c'`)
            expect(err.traceback).to.includes(`[string "..."]:7: in main chunk`)
            // Still reachable through the default logging path.
            expect(err.stack).to.includes('stack traceback:')
        }
    })

    it('should get only the last result on run', async () => {
        using state = await getState()

        const a = await state.doString(`return 1`)
        const b = await state.doString(`return 3`)
        const c = state.doStringSync(`return 2`)
        const d = state.doStringSync(`return 5`)

        expect(a).to.be.equal(1)
        expect(b).to.be.equal(3)
        expect(c).to.be.equal(2)
        expect(d).to.be.equal(5)
    })

    it('should get only the return values on call function', async () => {
        using state = await getState()
        state.set('hello', (name) => `Hello ${name}!`)

        const a = await state.doString(`return 1`)
        const b = state.doStringSync(`return 5`)
        const values = state.call('hello', 'joao')

        expect(a).to.be.equal(1)
        expect(b).to.be.equal(5)
        expect(values).to.have.length(1)
        expect(values[0]).to.be.equal('Hello joao!')
    })

    it('create a large string variable should succeed', async () => {
        using state = await getState()
        const str = 'a'.repeat(1000000)

        state.set('str', str)

        const res = await state.doString('return str')

        expect(res).to.be.equal(str)
    })

    it('execute a large string should succeed', async () => {
        using state = await getState()
        const str = 'a'.repeat(1000000)

        const res = await state.doString(`return [[${str}]]`)

        expect(res).to.be.equal(str)
    })

    it('a large multibyte string should keep its byte length', async function () {
        this.timeout(30_000)
        using state = await getState()
        const str = 'á'.repeat(500000)

        state.set('str', str)

        expect(await state.doString('return #str')).to.be.equal(1000000)
        expect(await state.doString('return str')).to.be.equal(str)
    })

    it('a string containing NUL should be pushed with its full length', async () => {
        using state = await getState()
        state.set('str', 'a\0b')

        expect(await state.doString('return #str')).to.be.equal(3)
    })

    it('a string containing NUL should be retrieved with its full length', async () => {
        using state = await getState()

        const res = await state.doString('return "x\\0y"')

        expect(res).to.be.equal('x\0y')
    })

    it('a string containing NUL should round trip unchanged', async () => {
        using state = await getState()
        const str = 'before\0middle\0after'
        state.set('str', str)

        expect(await state.doString('return str')).to.be.equal(str)
    })

    it('an empty string should round trip unchanged', async () => {
        using state = await getState()
        state.set('str', '')

        expect(await state.doString('return #str')).to.be.equal(0)
        expect(await state.doString('return str')).to.be.equal('')
    })

    it('short ASCII strings should retain every byte on first and repeated reads', async () => {
        using state = await getState()
        for (let length = 0; length <= 40; length++) {
            const value = String.fromCharCode(...Array.from({ length }, (_, index) => (index * 19) % 128))
            state.set('value', value)
            for (let read = 0; read < 3; read++) expect(state.get('value')).to.equal(value)
        }
    })

    it('getStringBytes should expose bytes that are not valid UTF-8', async () => {
        using state = await getState()
        await state.doString('value = string.char(0, 255, 128, 65)')

        state.module.lua_getglobal(state.address, 'value')
        const bytes = state.getStringBytes(-1)
        state.pop()

        expect(Array.from(bytes)).to.be.eql([0, 255, 128, 65])
    })

    it('getStringBytes should return undefined for a non string value', async () => {
        using state = await getState()
        state.pushValue({})

        expect(state.getStringBytes(-1)).to.be.undefined

        state.pop()
    })

    it('bytecode should round trip through the byte accessors', async () => {
        using state = await getState()
        await state.doString('bytecode = string.dump(load("return 42"))')

        state.module.lua_getglobal(state.address, 'bytecode')
        const bytes = state.getStringBytes(-1)
        state.pop()

        state.pushStringBytes(bytes)
        state.module.lua_setglobal(state.address, 'roundtripped')

        expect(await state.doString('return load(roundtripped)()')).to.be.equal(42)
    })

    it('negative integers should be pushed and retrieved as string', async () => {
        using state = await getState()
        state.set('value', -1)

        const res = await state.doString(`return tostring(value)`)

        expect(res).to.be.equal('-1')
    })

    it('negative integers should be pushed and retrieved as number', async () => {
        using state = await getState()
        state.set('value', -1)

        const res = await state.doString(`return value`)

        expect(res).to.be.equal(-1)
    })

    it('number greater than 32 bit int should be pushed and retrieved as string', async () => {
        using state = await getState()
        const value = 1689031554550
        state.set('value', value)

        const res = await state.doString(`return tostring(value)`)

        expect(res).to.be.equal(`${String(value)}`)
    })

    it('number greater than 32 bit int should be pushed and retrieved as number', async () => {
        using state = await getState()
        const value = 1689031554550
        state.set('value', value)

        const res = await state.doString(`return value`)

        expect(res).to.be.equal(value)
    })

    it('number greater than 32 bit int should be usable as a format argument', async () => {
        using state = await getState()
        const value = 1689031554550
        state.set('value', value)

        const res = await state.doString(`return ("%d"):format(value)`)

        expect(res).to.be.equal('1689031554550')
    })

    it('64-bit integers pushed through the raw Lua API should keep integer semantics', async () => {
        using state = await getState()
        const value = 9223372036854775807n

        state.module.lua_pushinteger(state.address, value)
        state.module.lua_setglobal(state.address, 'value')

        const asString = await state.doString(`return tostring(value)`)
        const asFormatted = await state.doString(`return ("%d"):format(value)`)

        state.module.lua_getglobal(state.address, 'value')
        const roundTrip = state.module.lua_tointegerx(state.address, -1, null)
        state.pop()

        expect(asString).to.be.equal('9223372036854775807')
        expect(asFormatted).to.be.equal('9223372036854775807')
        expect(roundTrip).to.be.equal(value)
    })

    it('integers outside the JS safe range should be retrieved as bigint', async () => {
        using state = await getState()

        expect(await state.doString('return math.maxinteger')).to.be.equal(9223372036854775807n)
        expect(await state.doString('return math.mininteger')).to.be.equal(-9223372036854775808n)
    })

    it('integers inside the JS safe range should be retrieved as number', async () => {
        using state = await getState()

        const res = await state.doString('return 1689031554550')

        expect(res).to.be.equal(1689031554550)
        expect(res).to.be.a('number')
    })

    it('an integral number should be pushed as a lua integer', async () => {
        using state = await getState()
        state.set('value', 2)

        expect(await state.doString('return math.type(value)')).to.be.equal('integer')
    })

    it('floats should be retrieved as number', async () => {
        using state = await getState()

        expect(await state.doString('return 1.5')).to.be.equal(1.5)
        expect(await state.doString('return math.type(1.5)')).to.be.equal('float')
    })

    it('a bigint should be pushed as a 64 bit lua integer', async () => {
        using state = await getState()
        state.set('value', 9223372036854775807n)

        expect(await state.doString('return tostring(value)')).to.be.equal('9223372036854775807')
        expect(await state.doString('return math.type(value)')).to.be.equal('integer')
        expect(await state.doString('return value')).to.be.equal(9223372036854775807n)
    })

    it('a bigint outside the lua integer range should throw', async () => {
        using state = await getState()

        expect(() => state.set('value', 2n ** 70n)).to.throw(RangeError)
    })

    it('an integral number too large for a lua integer should be pushed as a float', async () => {
        using state = await getState()
        state.set('value', 1e300)

        expect(await state.doString('return math.type(value)')).to.be.equal('float')
        expect(await state.doString('return value')).to.be.equal(1e300)
    })

    it('yielding across a C-call boundary in a JS callback into Lua does not break lua state', async () => {
        // A callback may await, but a coroutine.yield across a C-call boundary (here gsub's) still
        // raises 'attempt to yield across a C-call boundary'. This checks that surfacing that error
        // still leaves the lua global re-usable and doesn't cause JS to abort or some nonsense.
        using state = await getState()
        const testEmitter = new EventEmitter()
        state.set('yield', () => new Promise((resolve) => testEmitter.once('resolve', resolve)))
        const resPromise = state.doString(`
        local res = yield():next(function ()
            ("x"):gsub(".", function() coroutine.yield() end)
            return 15
        end)
        print("res", res:await())
      `)

        testEmitter.emit('resolve')
        await expect(resPromise).to.eventually.be.rejectedWith('attempt to yield across a C-call boundary')

        expect(await state.doString(`return 42`)).to.equal(42)
    })

    it('forced yield within JS callback from Lua doesnt cause vm to crash', async () => {
        using state = await getState({ limits: { timeout: 10 } })
        state.set('promise', Promise.resolve())
        const thread = state.newThread()
        thread.loadString(`
        promise:next(function ()
            while true do
              -- nothing
            end
        end):await()
      `)
        await expect(thread.run(0, { timeout: 5 })).to.eventually.be.rejectedWith('thread timeout exceeded')

        expect(await state.doString(`return 42`)).to.equal(42)
    })

    it('function callback timeout still allows timeout of caller thread', async () => {
        using state = await getState()
        state.set('promise', Promise.resolve())
        const thread = state.newThread()
        thread.loadString(`
        promise:next(function ()
            -- nothing
        end):await()
        while true do end
      `)
        await expect(thread.run(0, { timeout: 5 })).to.eventually.be.rejectedWith('thread timeout exceeded')
    })

    it('null injected and valid', async () => {
        using state = await getState()
        state.loadString(`
        local args = { ... }
        assert(args[1] == null, string.format("expected first argument to be null, got %s", tostring(args[1])))
        return null, args[1], tostring(null)
      `)
        state.pushValue(null)
        const res = await state.run(1)
        expect(res).to.deep.equal([null, null, 'null'])
    })

    it('null injected as nil', async () => {
        using state = await getState({ inject: false })
        state.loadString(`
        local args = { ... }
        assert(type(args[1]) == "nil", string.format("expected first argument to be nil, got %s", type(args[1])))
        return nil, args[1], tostring(nil)
      `)
        state.pushValue(null)
        const res = await state.run(1)
        // Without the sentinel a null is a nil, and a nil reads back as undefined.
        expect(res).to.deep.equal([undefined, undefined, 'nil'])
    })

    it('reassigning the null global should not affect pushing null', async () => {
        using state = await getState()
        await state.doString('null = 5')

        state.set('value', null)

        expect(await state.doString('return type(value)')).to.be.equal('userdata')
        expect(state.get('value')).to.be.null
    })

    it('reading a field off the null sentinel should be nil', async () => {
        using state = await getState()
        state.set('value', null)

        expect(await state.doString('return type(value.anything)')).to.be.equal('nil')
        expect(await state.doString('return value.anything == nil')).to.be.true
    })

    it('a pushed null should equal the injected null global', async () => {
        using state = await getState()
        state.set('value', null)

        expect(await state.doString('return value == null')).to.be.true
    })

    it('Nested callback from JS to Lua', async () => {
        using state = await getState()
        state.set('call', (fn) => fn())
        const res = await state.doString(`
        return call(function ()
          return call(function ()
            return 10
          end)
        end)
      `)
        expect(res).to.equal(10)
    })

    it('lots of doString calls should succeed', async () => {
        using state = await getState()
        const length = 10000

        for (let i = 0; i < length; i++) {
            const a = Math.floor(Math.random() * 100)
            const b = Math.floor(Math.random() * 100)
            const result = await state.doString(`return ${a} + ${b};`)
            expect(result).to.equal(a + b)
        }
    })

    it('lots of doStringSync calls should not grow the lua stack', async function () {
        this.timeout(30_000)
        using state = await getState()
        const startTop = state.getTop()

        for (let i = 0; i < 500; i++) {
            expect(state.doStringSync(`return ${i}`)).to.be.equal(i)
        }

        expect(state.getTop()).to.be.equal(startTop)
    })

    it('a failing doStringSync should not grow the lua stack', async () => {
        using state = await getState()
        const startTop = state.getTop()

        expect(() => state.doStringSync('error("boom")')).to.throw('boom')

        expect(state.getTop()).to.be.equal(startTop)
    })

    it('values returned by doStringSync should outlive the stack reset', async () => {
        using state = await getState()

        const fn = state.doStringSync('return function() return 3 end')
        const table = state.doStringSync('return { a = 1, b = { 2, 3 } }')

        expect(fn()).to.be.equal(3)
        expect(table).to.be.eql({ a: 1, b: [2, 3] })
    })

    it('many concurrent doString calls should succeed', async function () {
        this.timeout(15000)
        using state = await getState()
        const length = 55

        const promises = []
        for (let i = 0; i < length; i++) {
            promises.push(state.doString(`return ${i}`))
        }
        const results = await Promise.all(promises)

        for (let i = 0; i < length; i++) {
            expect(results[i]).to.equal(i)
        }
    })

    it('call should leave nothing on the stack, whether the function returns or raises', async () => {
        using state = await getState()
        state.doStringSync('function add(a, b) return a + b end function boom() error("kaboom") end')

        for (let i = 0; i < 5; i++) {
            expect(state.call('add', i, 1)).to.be.eql([i + 1])
            expect(() => state.call('boom')).to.throw('kaboom')
            expect(() => state.call('missing')).to.throw(TypeError)
        }

        expect(state.getTop()).to.be.equal(0)
    })

    it('get should leave nothing on the stack when the value has no JS representation', async () => {
        using state = await getState()

        for (let i = 0; i < 5; i++) {
            // A table holding the FILE* userdata of the standard streams.
            expect(() => state.get('io')).to.throw('has no JS representation')
        }

        expect(state.getTop()).to.be.equal(0)
    })

    it('a globals table that raises on an unknown name is an error from JS too, not a panic', async () => {
        using state = await getState()
        state.doStringSync(`setmetatable(_G, {
            __index = function(_, name) error('undefined variable ' .. name, 2) end,
            __newindex = function(_, name) error('undeclared variable ' .. name, 2) end,
        })`)

        for (let i = 0; i < 300; i++) {
            expect(() => state.get('missing')).to.throw(LuaError, 'undefined variable missing')
        }
        expect(() => state.set('fresh', 1)).to.throw(LuaError, 'undeclared variable fresh')
        expect(() => state.call('missing')).to.throw(LuaError, 'undefined variable missing')
        expect(() => state.getTable('missing', () => {})).to.throw(LuaError, 'undefined variable missing')
        expect(state.getTop()).to.be.equal(0)

        state.doStringSync('rawset(_G, "declared", 7)')
        expect(state.get('declared')).to.be.equal(7)
        state.set('declared', 8)
        expect(state.doStringSync('return declared')).to.be.equal(8)
    })

    it('a globals table is looked at when it is accessed, whenever it was given its metatable', async () => {
        using state = await getState()
        const strict = `setmetatable(_G, {
            __index = function(_, name) error('undefined variable ' .. name, 2) end,
            __newindex = function(_, name) error('undeclared variable ' .. name, 2) end,
        })`
        expect(state.get('print')).to.be.a('function')

        // Given by the very value being set, while it is read on its way into Lua.
        const value = copy({
            get field() {
                state.doStringSync(strict)
                return 1
            },
        })
        expect(() => state.set('fresh', value)).to.throw(LuaError, 'undeclared variable fresh')
        expect(() => state.get('missing')).to.throw(LuaError, 'undefined variable missing')
        expect(state.getTop()).to.be.equal(0)
    })

    it('a metatable given to the globals table from JS is one whose errors are caught too', async () => {
        using state = await getState()
        state.getGlobal('_G')
        state.setMetatable(-1, {
            // Raw, so that the globals table is not read into JS as the first argument.
            __index: raw(() => {
                throw new Error('no such global')
            }),
        })
        state.pop()

        expect(() => state.get('missing')).to.throw('no such global')
        expect(state.get('print')).to.be.a('function')
        expect(state.getTop()).to.be.equal(0)
    })

    it('an error value whose __tostring raises is still reported as an error', async () => {
        using state = await getState()
        const failing = `error(setmetatable({}, { __tostring = function() error('no description') end }))`

        expect(() => state.doStringSync(failing)).to.throw(LuaError, /^table: /)
        await expect(state.doString(failing)).to.eventually.be.rejectedWith(LuaError, /^table: /)
        expect(state.doStringSync('return 1 + 1')).to.be.equal(2)
    })

    it('a chunk is loaded intact when a finalizer pushes a string while it is being parsed', async () => {
        using state = await getState()
        // Strings share one buffer on their way into Lua, and the parser reads the chunk out of it.
        state.set('describe', () => 'Z'.repeat(20_000))
        state.doStringSync(`function litter()
            for i = 1, 200 do setmetatable({}, { __gc = function() describe() end }) end
        end`)
        let source = ''
        for (let i = 0; source.length < 20_000; i++) {
            source += `v${i} = "some string number ${i}"\n`
        }
        source += 'return "loaded"'

        for (let i = 0; i < 40; i++) {
            state.doStringSync('litter()')
            expect(state.doStringSync(source)).to.be.equal('loaded')
        }
    })
})

describe('Load mode', () => {
    it('loadString refuses bytecode by default', async () => {
        using state = await getState()
        // Produced and reloaded inside Lua so the bytes never round trip through a JS string.
        expect(
            state.doStringSync(`
            local d = string.dump(function() return 42 end)
            local f, err = load(d, 'c', 't')
            return err
        `),
        ).to.include('attempt to load a binary chunk')
    })

    it('the host loader refuses a binary chunk by default', async () => {
        using state = await getState()

        expect(() => state.loadString('\x1bLua\x55\x00')).to.throw('attempt to load a binary chunk')
    })

    it('mode bt opts back in', async () => {
        using state = await getState()

        expect(
            state.doStringSync(`
            local d = string.dump(function() return 42 end)
            return load(d, 'c', 'bt')()
        `),
        ).to.be.equal(42)
    })
})

describe('Marshalling', () => {
    class Thing {
        constructor(name) {
            this.name = name
        }
        getName() {
            return this.name
        }
    }

    it('opaque hides the members and reads back as the same value', async () => {
        using state = await getState()
        const thing = new Thing('bob')
        state.set('thing', opaque(thing))

        // An opaque userdata has no __index of its own, so Lua refuses to index it at all.
        await expect(state.doString('return thing.name')).to.eventually.be.rejectedWith('attempt to index a js_userdata value')
        expect(await state.doString('return thing')).to.be.equal(thing)
    })

    it('a metatable can only go on a value copied into a table', async () => {
        using state = await getState()

        // Lua has one metatable for every function, so setting it through one would change them all.
        expect(() =>
            state.set(
                'fn',
                copy(() => undefined, { metatable: { __name: 'js_fn' } }),
            ),
        ).to.throw('only a value copied into a Lua table can be given a metatable')
        expect(await state.doString('return getmetatable(print) == nil')).to.be.equal(true)
    })

    it('a copied wrapper carries the metatable around an opaque userdata', async () => {
        using state = await getState()
        state.set(
            'thing',
            copy(
                { inner: opaque(new Thing('bob')) },
                { metatable: { __name: 'js_thing', __index: (self, key) => (key === 'name' ? self.inner.getName() : null) } },
            ),
        )

        expect(await state.doString('return thing.name')).to.be.equal('bob')
    })

    it('copy copies an object instead of proxying it, and everything inside it', async () => {
        using state = await getState()
        state.set('plain', copy({ a: 1, list: [{ deep: true }], thing: new Thing('bob') }))

        expect(await state.doString('return type(plain)')).to.be.equal('table')
        expect(await state.doString('return type(plain.list) .. "," .. type(plain.list[1])')).to.be.equal('table,table')
        expect(await state.doString('return plain.list[1].deep')).to.be.equal(true)
        // An instance is copied like any object: its own fields, and nothing of its prototype.
        expect(await state.doString('return type(plain.thing) .. "," .. plain.thing.name .. "," .. type(plain.thing.getName)')).to.be.equal(
            'table,bob,nil',
        )
    })

    it('copy leaves what has a representation of its own, and what is wrapped to cross another way', async () => {
        using state = await getState()
        const thing = new Thing('bob')
        state.set(
            'plain',
            copy({
                fn: () => 'called',
                promise: Promise.resolve(1),
                error: new Error('kept'),
                proxied: proxy(thing),
                hidden: opaque(thing),
            }),
        )

        expect(await state.doString('return plain.fn()')).to.be.equal('called')
        expect(await state.doString('return plain.promise:await()')).to.be.equal(1)
        expect(await state.doString('return tostring(plain.error)')).to.be.equal('kept')
        expect(await state.doString('return plain.proxied:getName()')).to.be.equal('bob')
        expect(await state.doString('return plain.hidden')).to.be.equal(thing)
    })

    it('copy keeps cycles and shared references', async () => {
        using state = await getState()
        const shared = { n: 1 }
        const root = { a: shared, b: shared }
        root.self = root
        state.set('root', copy(root))

        expect(await state.doString('return root.self == root and root.a == root.b')).to.be.equal(true)
    })

    it('proxy forces a function through the proxy layer', async () => {
        using state = await getState()
        const fn = () => undefined
        fn.hello = 'world'
        state.set('fn', proxy(fn))

        expect(await state.doString('return fn.hello')).to.be.equal('world')
    })

    it('proxy keeps an object by reference in a state that copies', async () => {
        using state = await getState({ objects: 'copy' })
        const thing = new Thing('bob')
        state.set('copied', thing)
        state.set('proxied', proxy(thing))

        expect(await state.doString('return type(copied) .. "," .. type(proxied)')).to.be.equal('table,userdata')
        await state.doString('proxied.name = "alice"')
        expect(thing.name).to.be.equal('alice')
    })

    it('the last wrapper is the one that counts', async () => {
        using state = await getState()
        state.set('thing', copy(opaque({ a: 1 })))

        expect(await state.doString('return thing.a')).to.be.equal(1)
    })

    it('a wrapped primitive is the primitive', async () => {
        using state = await getState()
        state.set('n', copy(5))
        state.set('s', opaque('text'))

        expect(await state.doString('return n + 1')).to.be.equal(6)
        expect(await state.doString('return s')).to.be.equal('text')
    })

    it('a copy with a metatable that is referenced twice is one table with that metatable', async () => {
        using state = await getState()
        const shared = copy({ a: 1 }, { metatable: { __index: { hello: 'world' } } })

        state.set('pair', copy({ first: shared, second: shared }))

        expect(state.doStringSync('return pair.first == pair.second')).to.be.true
        expect(state.doStringSync('return pair.second.hello')).to.be.equal('world')
    })

    it('a copy with a metatable keeps it when the same object is referenced plainly first', async () => {
        using state = await getState()
        const plain = { a: 1 }

        state.set('pair', copy({ first: plain, second: copy(plain, { metatable: { __index: { hello: 'world' } } }) }))

        expect(state.doStringSync('return pair.first == pair.second')).to.be.true
        expect(state.doStringSync('return pair.first.hello')).to.be.equal('world')
    })
})

describe('Memory', () => {
    it('memory.max turns tracing on by itself', async () => {
        const lua = await getLua()
        using state = lua.createState({ memory: { max: 4 * 1024 * 1024 } })

        expect(state.memory).to.not.be.undefined
        expect(state.memory.max).to.be.equal(4 * 1024 * 1024)
        expect(state.memory.used).to.be.greaterThan(0)
    })

    it('a max too small to hold a state is reported as such', async () => {
        const lua = await getLua()

        expect(() => lua.createState({ memory: { max: 1000 } })).to.throw('memory.max of 1000 bytes')
    })

    it('memory is a live view', async () => {
        using state = await getState({ memory: { trace: true } })

        const before = state.memory.used
        await state.doString('big = {} for i = 1, 5000 do big[i] = i end')

        expect(state.memory.used).to.be.greaterThan(before)
    })

    it('setting a value that does not fit under the cap is an error rather than a panic', async () => {
        using state = await getState({ memory: { max: 1024 * 1024 } })

        expect(() => state.set('big', 'x'.repeat(4 * 1024 * 1024))).to.throw(LuaError, 'not enough memory')
        expect(() => state.set('list', copy(Array.from({ length: 500_000 }, (_, i) => i)))).to.throw(LuaError, 'not enough memory')

        state.set('small', 'fits')
        expect(state.get('small')).to.be.equal('fits')
        expect(state.getTop()).to.be.equal(0)
    })
})

describe('Synchronous runs', () => {
    it('do not leak stack onto the state between calls', async () => {
        using state = await getState()
        const top = state.getTop()

        for (let i = 0; i < 50; i++) {
            state.doStringSync('return 1')
        }

        expect(state.getTop()).to.be.equal(top)
    })

    it('a hook installed for a sync run does not outlive it', async () => {
        using state = await getState()

        state.doStringSync('return 1', { timeout: 1000 })

        expect(state.module.lua_gethook(state.address)).to.be.equal(0)
    })
})
