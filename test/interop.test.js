import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import { expect } from 'chai'
import { LuaMultiReturn, LuaRuntime, raw } from '../dist/index.js'
import { getState } from './utils.js'

describe('Function identity', () => {
    it('a Lua function read twice is the same JS function', async () => {
        using state = await getState()
        state.set('same', (a, b) => a === b)

        expect(await state.doString('local f = function() end return same(f, f)')).to.be.true
        expect(await state.doString('return same(function() end, function() end)')).to.be.false
        expect(state.get('print')).to.be.equal(state.get('print'))
    })

    it('a Lua function handed to JS and back is the function it was', async () => {
        using state = await getState()
        state.set('id', (value) => value)

        expect(await state.doString('local f = function() end return id(f) == f')).to.be.true
        expect(await state.doString('return id(print) == print')).to.be.true
    })

    it('a JS function handed to Lua and back is the function it was', async () => {
        using state = await getState()
        const fn = () => 1
        state.set('fn', fn)

        expect(state.get('fn')).to.be.equal(fn)
        expect(await state.doString('return fn')).to.be.equal(fn)
    })

    it('a listener written in Lua can be removed again', async () => {
        using state = await getState()
        const emitter = new EventEmitter()
        state.set('emitter', emitter)

        await state.doString(`
            local handler = function() end
            emitter:on('x', handler)
            emitter:off('x', handler)
        `)
        expect(emitter.listenerCount('x')).to.be.equal(0)
    })

    it('a Lua function stored in a JS object is read back as itself, not as a method', async () => {
        using state = await getState()
        const listeners = []
        state.set('listeners', listeners)

        expect(
            await state.doString(`
                local handler = function(a, b) return a, b end
                listeners:push(handler)
                local first, second = listeners[1](listeners, 2)
                return listeners[1] == handler and first == listeners and second == 2
            `),
        ).to.be.true
    })

    it('a Proxy around a Lua function is a JS function of its own', async () => {
        using state = await getState()
        const increment = state.doStringSync('return function(n) return n + 1 end')
        const traced = new Proxy(increment, { apply: () => 100 })
        const copied = Object.assign(() => 200, increment)

        state.set('increment', increment)
        state.set('traced', traced)
        state.set('copied', copied)
        expect(state.doStringSync('return { increment(1), traced(1), copied(1) }')).to.be.eql([2, 100, 200])
        expect(state.get('traced')).to.be.equal(traced)
    })

    it('a function is not confused with another state’s', async () => {
        const lua = await LuaRuntime.load()
        using first = lua.createState()
        using second = lua.createState()
        const double = first.doStringSync('return function(n) return n * 2 end')

        // Another state cannot hold the function itself, so there it is a JS function that calls it.
        second.set('double', double)
        expect(second.doStringSync('return double(21)')).to.be.equal(42)
        expect(second.isLuaFunction(second.get('double'))).to.be.false
    })

    it('a wrapper reports the parameters its Lua function declares as its length', async () => {
        using state = await getState()

        expect(state.doStringSync('return function(err, req, res, next) end')).to.have.length(4)
        expect(state.doStringSync('return function(a, ...) end')).to.have.length(1)
        expect(state.doStringSync('return function() end')).to.have.length(0)
        expect(state.get('print')).to.have.length(0)
    })

    it('an asynchronous function declares the parameters of the function it runs', async () => {
        using state = await getState()

        // Lua's async(fn), which Express has to tell an error handler from a middleware by.
        const handler = state.doStringSync('return async(function(err, req, res, next) return next end)')
        expect(handler).to.have.length(4)
        expect(await handler(1, 2, 3, 4)).to.be.equal(4)
        expect(state.doStringSync('return async(function(a, ...) end)')).to.have.length(1)
        expect(state.doStringSync('return async(function(...) end)')).to.have.length(0)

        // And state.async(fn), from JS.
        expect(state.async(state.doStringSync('return function(req, res, next) end'))).to.have.length(3)
        expect(state.async(state.doStringSync('return function(...) end'))).to.have.length(0)
    })

    it('an asynchronous function passes on the arguments it is called with, however many it declares', async () => {
        using state = await getState()
        const count = state.doStringSync(`return async(function(a, b, ...) return select('#', ...) * 100 + (b or 10) + (a or 1) end)`)

        expect(await count()).to.be.equal(11)
        expect(await count(2)).to.be.equal(12)
        expect(await count(2, 20)).to.be.equal(22)
        expect(await count(2, 20, 'x', 'y', 'z')).to.be.equal(322)
        // Past what a wrapper declares for itself, the function is still called with all of them.
        const many = Array.from({ length: 150 }, (_, index) => `p${index + 1}`).join(', ')
        const last = state.doStringSync(`return async(function(${many}) return p150 end)`)
        expect(await last(...Array.from({ length: 150 }, (_, index) => index + 1))).to.be.equal(150)
    })

    it('state.async still takes the one wrapper of a Lua function', async () => {
        using state = await getState()
        const add = state.doStringSync('add = function(a, b) return a + b end return add')

        expect(state.get('add')).to.be.equal(add)
        expect(await state.async(state.get('add'))(1, 2)).to.be.equal(3)
    })
})

describe('nil and undefined', () => {
    it('a nil is undefined in JS, as an argument, a result and a global', async () => {
        using state = await getState()
        const kinds = (...args) => args.map((arg) => (arg === null ? 'null' : typeof arg)).join(',')
        state.set('kinds', kinds)
        state.set('result', (fn) => kinds(fn()))

        expect(await state.doString('return kinds(nil, 1, nil)')).to.be.equal('undefined,number,undefined')
        expect(await state.doString('return result(function() end)')).to.be.equal('undefined')
        expect(await state.doString('return result(function() return nil end)')).to.be.equal('undefined')
        expect(await state.doString('return nil')).to.be.undefined
        expect(state.get('nothingByThisName')).to.be.undefined
    })

    it('a default parameter applies to an argument Lua left out or passed as nil', async () => {
        using state = await getState()
        state.set('greet', (name = 'world') => `hello ${name}`)

        expect(await state.doString('return greet()')).to.be.equal('hello world')
        expect(await state.doString('return greet(nil)')).to.be.equal('hello world')
    })

    it('the null sentinel is what reads as null', async () => {
        using state = await getState()
        state.set('kind', (value) => (value === null ? 'null' : typeof value))

        expect(await state.doString('return kind(null)')).to.be.equal('null')
        expect(await state.doString('return null')).to.be.null
        expect(await state.doString('return function() return null end').then((fn) => fn())).to.be.null
    })

    it('a nil that went through JS is still a nil, with the sentinel injected', async () => {
        using state = await getState()
        state.set('id', (value) => value)

        // Read as null it would come back as the sentinel, which is truthy.
        expect(await state.doString('return id(nil) == nil and not id(nil)')).to.be.true
    })

    it('an asynchronous Lua function can return null', async () => {
        using state = await getState()

        expect(await state.async(state.doStringSync('return function() return null end'))()).to.be.null
        expect(await state.async(state.doStringSync('return function() return nil end'))()).to.be.undefined
        expect(await state.async(state.doStringSync('return function() end'))()).to.be.undefined
    })

    it('a JS function that returns undefined returns one nil', async () => {
        using state = await getState()
        const map = new Map([['a', 1]])
        state.set('map', map)
        state.set('nothing', () => undefined)

        expect(await state.doString(`return select('#', nothing())`)).to.be.equal(1)
        expect(await state.doString(`return type(map:get('missing'))`)).to.be.equal('nil')
        expect(
            await state.doString(`local t = {} table.insert(t, map:get('a')) table.insert(t, map:get('missing')) return #t`),
        ).to.be.equal(1)
    })

    it('an empty LuaMultiReturn is how a JS function returns nothing', async () => {
        using state = await getState()
        state.set('none', () => LuaMultiReturn.of())

        expect(await state.doString(`return select('#', none())`)).to.be.equal(0)
    })
})

describe('Proxied methods', () => {
    const target = { count: (...args) => args.length }

    it('the receiver of a call written with a colon is not an argument', async () => {
        using state = await getState()
        state.set('target', target)

        expect(await state.doString('return target:count()')).to.be.equal(0)
        expect(await state.doString('return target:count(1)')).to.be.equal(1)
        expect(await state.doString('return target:count(target)')).to.be.equal(1)
        expect(await state.doString('return target.count()')).to.be.equal(0)
        expect(await state.doString('return target.count(1)')).to.be.equal(1)
    })

    it('a first argument that is the object itself is taken for the receiver, however the call is written', async () => {
        using state = await getState()
        const set = new Set()
        state.set('target', target)
        state.set('set', set)

        expect(await state.doString('return target.count(target)')).to.be.equal(0)
        expect(await state.doString('return target.count(target, 1)')).to.be.equal(1)
        expect(await state.doString('return select(2, pcall(target.count, target))')).to.be.equal(0)
        expect(await state.doString('local count = target.count return count(target)')).to.be.equal(0)

        // So an object is passed to its own method with a colon.
        await state.doString('set:add(set)')
        expect(set.has(set)).to.be.true
        expect(await state.doString('return set:has(set)')).to.be.true
    })

    // Lua tells a method call from a field access only where it compiles one with OP_SELF, which
    // takes the name from the first 256 constants of the function and as a short string. Past
    // either limit `object:name()` is the same instructions as `object.name(object)`, so going by
    // how the call was written would hand these the receiver as an argument.
    it('a method call is one wherever in a function it is, and whatever its name', async () => {
        using state = await getState()
        const named = { ...target, aMethodWithANameTooLongToBeAShortStringInLua: (...args) => args.length }
        state.set('target', named)
        const constants = Array.from({ length: 300 }, (_, index) => `_ = "constant ${index}"`).join(' ')

        expect(state.doStringSync(`${constants}\nreturn target:count()`)).to.be.equal(0)
        expect(state.doStringSync(`${constants}\nreturn target:count(1)`)).to.be.equal(1)
        expect(state.doStringSync('return target:aMethodWithANameTooLongToBeAShortStringInLua(1)')).to.be.equal(1)
    })
})

describe('Typed arrays', () => {
    it('a typed array is indexed from 1, as # and ipairs count it', async () => {
        using state = await getState()
        const bytes = new Uint8Array([97, 98, 99])
        state.set('bytes', bytes)

        expect(await state.doString('return { bytes[1], bytes[#bytes], bytes[0], bytes[4] }')).to.be.eql([97, 99])
        expect(await state.doString('local sum = 0 for _, byte in ipairs(bytes) do sum = sum + byte end return sum')).to.be.equal(294)
        expect(await state.doString('local keys = {} for key in pairs(bytes) do keys[#keys + 1] = key end return keys')).to.be.eql([
            1, 2, 3,
        ])

        await state.doString('bytes[1] = 65')
        expect(bytes[0]).to.be.equal(65)
    })

    it('a Buffer is a typed array', async () => {
        using state = await getState()
        state.set('buffer', Buffer.from('abc'))

        expect(await state.doString('return { buffer[1], buffer[#buffer] }')).to.be.eql([97, 99])
        expect(await state.doString('return buffer:equals(buffer)')).to.be.true
    })

    it('a DataView is not a sequence', async () => {
        using state = await getState()
        state.set('view', new DataView(new ArrayBuffer(4)))

        expect(await state.doString('return view.byteLength')).to.be.equal(4)
        expect(await state.doString('return view[1]')).to.be.undefined
    })

    it('a view of another realm is told apart the same way', async () => {
        using state = await getState()
        for (const view of [runInNewContext('new DataView(new ArrayBuffer(1))'), runInNewContext('new Uint8Array([7, 8])')]) {
            view.label = 'view'
            state.set('view', view)
            // Counted by a loop that gives up, which pairs over a sequence with no length never did.
            const seen = await state.doString(`
                local keys = 0
                for _ in pairs(view) do
                    keys = keys + 1
                    if keys == 5 then break end
                end
                return { first = view[1], keys = keys }
            `)
            expect(seen).to.be.eql(view.length === 2 ? { first: 7, keys: 2 } : { keys: 1 })
        }
    })
})

describe('Nested calls', () => {
    it('a call made from a coroutine of the script is nested in that coroutine', async () => {
        using state = await getState()
        let depth = 0
        state.set('each', (n, fn) => {
            depth = Math.max(depth, n)
            return fn(n)
        })

        // Every level is a coroutine.wrap and a call from JS, which are two C calls deep each.
        const [ok, message] = await state.doString(`
            local function walk(n)
                coroutine.wrap(function() each(n + 1, walk) end)()
            end
            return { pcall(walk, 0) }
        `)
        expect(ok).to.be.false
        expect(String(message)).to.include('C stack overflow')
        expect(depth).to.be.within(50, 110)
        expect(await state.doString('collectgarbage() return 1 + 1')).to.be.equal(2)
    })

    it('Lua, to JS, to Lua nests as deep as Lua lets C calls nest, and no deeper', async () => {
        using state = await getState()
        state.set('each', (n, fn) => fn(n))
        const walk = (depth) =>
            state.doString(`
                local function walk(n)
                    if n > 0 then each(n - 1, function(m) walk(m) end) end
                end
                return { pcall(walk, ${depth}) }
            `)

        expect(await walk(150)).to.be.eql([true])
        const [ok, message] = await walk(5000)
        expect(ok).to.be.false
        expect(String(message)).to.include('C stack overflow')

        // The state is as good as before: a collection is what found the damage when there was some.
        expect(await state.doString('collectgarbage() collectgarbage() return 1 + 1')).to.be.equal(2)
        expect(await walk(150)).to.be.eql([true])
    })

    it('an overflow that nothing catches is a LuaError, and the state survives it', async () => {
        using state = await getState()
        state.set('again', (fn) => fn())

        await expect(state.doString('local function forever() again(forever) end forever()')).to.be.rejectedWith('C stack overflow')
        expect(await state.doString('return 1 + 1')).to.be.equal(2)
    })
})

describe('Stack growth', () => {
    const numbers = Array.from({ length: 300 }, (_, index) => index + 1)

    it('a Lua function takes more arguments than a new stack has room for', async () => {
        using state = await getState()
        const count = state.doStringSync(`function count(...) return select('#', ...) end return count`)

        expect(count(...numbers)).to.be.equal(300)
        expect(state.call('count', ...numbers)[0]).to.be.equal(300)
        expect(await state.async(count)(...numbers)).to.be.equal(300)
        expect(
            await state.doString(`
                local list = {}
                for index = 1, 300 do list[index] = index end
                return async(count)(table.unpack(list)):await()
            `),
        ).to.be.equal(300)
    })

    it('a JS function returns more values than a C function has room for', async () => {
        using state = await getState()
        state.set('many', () => LuaMultiReturn.from(numbers))

        expect(await state.doString(`return select('#', many())`)).to.be.equal(300)
        expect(await state.doString(`return (select(300, many()))`)).to.be.equal(300)
    })

    it('an object nested deeper than a stack has room for is copied whole, both ways', async () => {
        using state = await getState({ objects: 'copy' })
        const depth = 500
        let nested = { depth: 0 }
        for (let level = 1; level < depth; level++) {
            nested = { depth: level, inner: nested }
        }
        state.set('nested', nested)

        expect(
            await state.doString(`
                local levels, value = 0, nested
                while value do levels, value = levels + 1, value.inner end
                return levels
            `),
        ).to.be.equal(depth)
        expect(state.get('nested')).to.be.eql(nested)
        expect(await state.doString('collectgarbage() return nested.depth')).to.be.equal(depth - 1)
    })

    it('a raw function can make room for what it pushes', async () => {
        using state = await getState()
        state.set(
            'fill',
            raw((thread) => {
                thread.ensureStack(1000)
                for (let index = 0; index < 1000; index++) {
                    thread.pushValue(index)
                }
                return 1000
            }),
        )

        expect(await state.doString(`return select('#', fill())`)).to.be.equal(1000)
    })
})
