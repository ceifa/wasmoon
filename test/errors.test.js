import { LuaRuntime, LuaError, copy, opaque, proxy } from '../dist/index.js'
import { expect } from 'chai'
import { getState } from './utils.js'

describe('LuaError', () => {
    it('keeps the raised value, message and traceback apart', async () => {
        using state = await getState()

        try {
            await state.doString(`error({ code = 7 })`)
            throw new Error('should not be reached')
        } catch (err) {
            expect(err).to.be.instanceOf(LuaError)
            expect(err.code).to.be.equal(2)
            expect(err.luaValue).to.be.eql({ code: 7 })
            expect(err.message).to.not.include('stack traceback:')
            expect(err.traceback).to.include('stack traceback:')
        }
    })

    it('a JS error thrown through Lua keeps its own stack', async () => {
        using state = await getState()
        const thrown = new Error('from js')
        state.set('boom', () => {
            throw thrown
        })

        try {
            await state.doString('boom()')
            throw new Error('should not be reached')
        } catch (err) {
            expect(err.luaValue).to.be.equal(thrown)
            expect(err.stack).to.be.equal(thrown.stack)
        }
    })
})

describe('Errors that cross JS on their way through Lua', () => {
    const withEach = async (config) => {
        const state = await getState(config)
        state.set('each', (fn) => fn())
        return state
    }

    it('a table raised in a callback is that table again when Lua catches it', async () => {
        using state = await withEach()

        expect(
            await state.doString(`
                local raised = setmetatable({ code = 7 }, { __tostring = function() return 'E7' end })
                local ok, caught = pcall(each, function() error(raised) end)
                return not ok and caught == raised and getmetatable(caught) ~= nil and tostring(caught) == 'E7'
            `),
        ).to.be.true
    })

    it('a message raised in a callback is caught as the string it was', async () => {
        using state = await withEach()

        expect(
            await state.doString(`local ok, caught = pcall(each, function() error('boom', 0) end) return { type(caught), caught }`),
        ).to.be.eql(['string', 'boom'])
    })

    it('a JS error thrown under a callback is caught as that error, not as a LuaError', async () => {
        using state = await withEach()
        const thrown = new TypeError('not that')
        state.set('boom', () => {
            throw thrown
        })
        state.set('same', (error) => error === thrown)

        expect(
            await state.doString(`local ok, caught = pcall(each, function() boom() end) return { caught.name, same(caught) }`),
        ).to.be.eql(['TypeError', true])
        // And it leaves Lua as the error it has been all along.
        await expect(state.doString('each(function() boom() end)')).to.be.rejected.then((error) => {
            expect(error.luaValue).to.be.equal(thrown)
        })
    })

    it('a LuaError handed to Lua is the value it was raised with, whichever way it gets there', async () => {
        using state = await withEach()
        const error = await state.doString(`raised = { code = 7 } error(raised)`).catch((caught) => caught)
        expect(error).to.be.instanceOf(LuaError)

        // Raised again: thrown by a function, or the rejection of an awaited promise.
        state.set('rethrow', () => {
            throw error
        })
        expect(await state.doString('local ok, why = pcall(rethrow) return why == raised')).to.be.true
        state.set('failed', Promise.reject(error))
        expect(await state.doString('local ok, why = pcall(function() return failed:await() end) return why == raised')).to.be.true

        // As a value: a global, and the argument an error handler is called with.
        state.set('caught', error)
        expect(await state.doString('return caught == raised')).to.be.true
        state.set('handle', (handler) => handler(error))
        expect(await state.doString('return handle(function(err) return err == raised and err.code end)')).to.be.equal(7)
    })

    it('the handler of a promise:catch is given the value that was raised, not the LuaError', async () => {
        using state = await withEach()
        // What a JS caller makes of a Lua function that fails: a promise rejected with a LuaError.
        state.set('failing', () => state.doString(`error({ code = 404 })`))

        expect(
            await state.doString(`
                local seen
                failing():catch(function(err) seen = { type(err), err.code } end):await()
                return seen
            `),
        ).to.be.eql(['table', 404])
    })

    it('a table raised in another state arrives as a table of its own', async () => {
        using state = await withEach()
        using other = await getState()
        const error = await other.doString(`error({ code = 7 })`).catch((caught) => caught)

        state.set('caught', error)
        expect(await state.doString('return { type(caught), caught.code }')).to.be.eql(['table', 7])
    })

    it('a value that JS cannot hold as it is comes back as it was: bytes, a float, a coroutine', async () => {
        using state = await withEach()

        expect(
            await state.doString(`
                local ok, bytes = pcall(each, function() error(string.char(255, 0, 254), 0) end)
                local ok, float = pcall(each, function() error(1.0) end)
                local ok, integer = pcall(each, function() error(1) end)
                local co = coroutine.create(function() end)
                local ok, thread = pcall(each, function() error(co) end)
                return { { string.byte(bytes, 1, -1) }, math.type(float), math.type(integer), thread == co }
            `),
        ).to.be.eql([[255, 0, 254], 'float', 'integer', true])
    })

    it('a coroutine raised in one state is not pushed into another', async () => {
        using state = await getState()
        using other = await getState()
        const error = await other.doString(`error(coroutine.create(function() end))`).catch((caught) => caught)

        state.set('rethrow', () => {
            throw error
        })
        // The error object stands in for what this state has no way to hold.
        expect(await state.doString('local ok, caught = pcall(rethrow) return type(caught)')).to.be.equal('userdata')
        expect(() => state.set('thread', error.luaValue)).to.throw('another state')
    })
})

describe('Tracebacks', () => {
    const failure = async (run) => {
        try {
            await run()
        } catch (error) {
            return error
        }
        throw new Error('should not be reached')
    }
    const frames = (error) => error.traceback.split('\n\t').slice(1)

    for (const [name, run] of [
        ['doString', (state, code) => state.doString(code, { name: '=chunk' })],
        ['doStringSync', (state, code) => state.doStringSync(code, { name: '=chunk' })],
    ]) {
        it(`${name}: a runtime error in the main chunk has the frame it happened in`, async () => {
            using state = await getState()
            const error = await failure(() => run(state, 'local missing\nreturn missing.field'))

            expect(frames(error)).to.be.eql(['chunk:2: in main chunk'])
            expect(error.stack).to.include(error.traceback)
        })

        it(`${name}: a call to error has the frames under it`, async () => {
            using state = await getState()
            const error = await failure(() => run(state, `local function fail() error('boom') end\nfail()`))

            expect(error.message).to.be.equal('chunk:1: boom')
            expect(frames(error)).to.be.eql(
                ["[C]: in global 'error'", "chunk:1: in upvalue 'fail'", 'chunk:2: in main chunk'].map((frame) =>
                    frame.replace("upvalue 'fail'", "local 'fail'"),
                ),
            )
        })

        it(`${name}: an error under a callback has the frames of every call it went through`, async () => {
            using state = await getState()
            state.set('each', (fn) => fn())
            const error = await failure(() =>
                run(
                    state,
                    [
                        'local function inner() local missing; return missing.field end',
                        'local function middle() each(inner) end',
                        'each(middle)',
                    ].join('\n'),
                ),
            )

            expect(error.luaValue).to.be.equal("chunk:1: attempt to index a nil value (local 'missing')")
            expect(frames(error)).to.be.eql([
                'chunk:1: in function <chunk:1>',
                "[C]: in global 'each'",
                'chunk:2: in function <chunk:2>',
                "[C]: in global 'each'",
                'chunk:3: in main chunk',
            ])
        })

        it(`${name}: an error that was caught leaves nothing in the traceback of the next`, async () => {
            using state = await getState()
            state.set('each', (fn) => fn())
            const error = await failure(() =>
                run(state, ["local function inner() error('boom', 0) end", 'pcall(each, inner)', "error('boom', 0)"].join('\n')),
            )

            expect(frames(error)).to.be.eql(["[C]: in global 'error'", 'chunk:3: in main chunk'])
        })
    }

    it('an awaited rejection continues the traceback of the function that failed', async () => {
        using state = await getState()
        const error = await failure(() =>
            state.doString(
                ['local failing = async(function() local missing; return missing.field end)', 'return failing():await()'].join('\n'),
                { name: '=chunk' },
            ),
        )

        expect(frames(error)[0]).to.be.equal('chunk:1: in function <chunk:1>')
        expect(frames(error).at(-1)).to.be.equal('chunk:2: in main chunk')
    })

    it('a syntax error has no traceback to give', async () => {
        using state = await getState()
        const error = await failure(() => state.doString('this is not lua'))

        expect(error.traceback).to.be.undefined
    })

    it('a failed call leaves on the stack what it always did', async () => {
        using state = await getState()
        state.doStringSync(`function fail() error('boom') end`)
        const top = state.getTop()
        state.getGlobal('fail')

        expect(() => state.runSync()).to.throw('boom')
        // The error value, and nothing of what the message handler kept for the traceback.
        expect(state.getTop()).to.be.equal(top + 1)
        expect(state.getValue(-1)).to.include('boom')
        state.setTop(top)
    })

    it('two runs that fail at once each keep their own frames', async () => {
        using state = await getState()
        state.set('each', (fn) => fn())
        const run = (name) => failure(() => state.doString('local function inner() error("same", 0) end each(inner)', { name: `=${name}` }))

        const [first, second] = await Promise.all([run('first'), run('second')])
        expect(frames(first)).to.be.eql([
            "[C]: in global 'error'",
            'first:1: in function <first:1>',
            "[C]: in global 'each'",
            'first:1: in main chunk',
        ])
        expect(frames(second)).to.be.eql([
            "[C]: in global 'error'",
            'second:1: in function <second:1>',
            "[C]: in global 'each'",
            'second:1: in main chunk',
        ])
    })

    it('a call that fails inside a __close handler leaves the traceback of the error being unwound', async () => {
        using state = await getState()
        state.set('each', (fn) => fn())
        state.set('cleanup', () => {
            try {
                state.doStringSync('each(function() error("inner") end)', { name: '=cleanup' })
            } catch {
                // What the handler does about its own failure is its business.
            }
        })

        const error = await failure(() =>
            state.doStringSync('local guard <close> = setmetatable({}, { __close = cleanup })\nerror("outer")', { name: '=outer' }),
        )
        expect(error.message).to.be.equal('outer:2: outer')
        expect(frames(error)).to.be.eql(["[C]: in global 'error'", 'outer:2: in main chunk'])
    })
})

describe('JS errors in Lua', () => {
    const setThrow = (state, error = new Error('kaboom')) =>
        state.set('boom', () => {
            throw error
        })
    const catchIt = (expression) => `local ok, err = pcall(boom) return ${expression}`

    // The bare message is the tell: the proxy layer would leave tostring to Error.prototype, which
    // prefixes it with "Error: ".
    for (const [name, options] of [
        ['a state that proxies its objects', { objects: 'proxy' }],
        ['a state that copies its objects', { objects: 'copy' }],
    ]) {
        it(`should render as the message in ${name}`, async () => {
            using state = await getState(options)
            setThrow(state)

            expect(await state.doString(catchIt('type(err)'))).to.be.equal('userdata')
            expect(await state.doString(catchIt('tostring(err)'))).to.be.equal('kaboom')
        })
    }

    it('should expose the message, name and stack', async () => {
        using state = await getState()
        setThrow(state)

        expect(await state.doString(catchIt('err.message'))).to.be.equal('kaboom')
        expect(await state.doString(catchIt('err.name'))).to.be.equal('Error')
        expect(await state.doString(catchIt('type(err.stack)'))).to.be.equal('string')
    })

    it('should expose what the error carries as its own properties', async () => {
        using state = await getState()
        setThrow(state, Object.assign(new Error('not found', { cause: new Error('root') }), { code: 'ENOENT', errno: -2 }))

        expect(await state.doString(catchIt('err.code'))).to.be.equal('ENOENT')
        expect(await state.doString(catchIt('err.errno'))).to.be.equal(-2)
        expect(await state.doString(catchIt('err.cause.message'))).to.be.equal('root')
    })

    it('should read an unknown field as nil, and nothing inherited', async () => {
        using state = await getState()
        setThrow(state)

        expect(await state.doString(catchIt('type(err.nope)'))).to.be.equal('nil')
        expect(await state.doString(catchIt('err.nope == nil'))).to.be.equal(true)
        expect(await state.doString(catchIt('err.constructor == nil and err.toString == nil'))).to.be.equal(true)
    })

    it('should be read-only', async () => {
        using state = await getState()
        setThrow(state)

        await expect(state.doString(catchIt('err.message = "rewritten"'))).to.eventually.be.rejected
    })

    it('should come back to JS as the error that was thrown', async () => {
        using state = await getState({ objects: 'copy' })
        const thrown = new Error('kaboom')
        setThrow(state, thrown)

        expect(await state.doString(catchIt('err'))).to.be.equal(thrown)
    })

    // Claiming every Error on type alone would swallow these.
    describe('should defer to an explicit wrapper', () => {
        const cases = [
            ['opaque', opaque, 'userdata', 'js_userdata'],
            ['proxy', proxy, 'userdata', 'Error: kaboom'],
            ['copy', copy, 'table', 'table:'],
        ]

        for (const [name, wrap, luaType, rendering] of cases) {
            it(name, async () => {
                using state = await getState()
                state.set('wrapped', wrap(new Error('kaboom')))

                expect(await state.doString('return type(wrapped)')).to.be.equal(luaType)
                expect(await state.doString('return tostring(wrapped)')).to.include(rendering)
            })
        }
    })

    it('should defer to a class defined for it', async () => {
        using state = await getState()
        class HttpError extends Error {
            constructor(status) {
                super(`status ${status}`)
                this.status = status
            }
            isClientError() {
                return this.status >= 400 && this.status < 500
            }
        }
        state.defineClass(HttpError)
        const thrown = new HttpError(404)
        setThrow(state, thrown)

        expect(await state.doString(catchIt('err:isClientError()'))).to.be.equal(true)
        await expect(state.doString('boom()')).to.eventually.be.rejected.then((error) => {
            expect(error.luaValue).to.be.equal(thrown)
        })
    })

    it('should expose an Error constructor to lua when injecting', async () => {
        using state = await getState()

        expect(await state.doString('return tostring(Error.create("made in lua"))')).to.be.equal('made in lua')
        expect(await state.doString('return Error.create("made in lua").message')).to.be.equal('made in lua')
    })

    it('should not expose the Error constructor when it is not injected', async () => {
        using state = await getState({ inject: ['Promise'] })

        expect(await state.doString('return type(Error)')).to.be.equal('nil')
    })
})

describe('Unrepresentable values', () => {
    it('getValue throws instead of returning an opaque handle', async () => {
        using state = await getState()
        const thread = state.newThread()
        thread.module.lua_newuserdatauv(thread.address, 4, 0)

        expect(() => thread.getValue(-1)).to.throw('has no JS representation')
    })

    it('the address is still reachable through getPointer', async () => {
        using state = await getState()
        const thread = state.newThread()
        thread.module.lua_newuserdatauv(thread.address, 4, 0)

        expect(thread.getPointer(-1)).to.be.greaterThan(0)
    })
})

describe('Warnings', () => {
    it('onWarn receives diagnostics instead of the console', async () => {
        const lua = await LuaRuntime.load()
        const seen = []
        using state = lua.createState({ onWarn: (message) => seen.push(message) })

        state.getTable('_G', () => {
            // Leaves the stack unbalanced on purpose.
            state.module.lua_pushnil(state.address)
        })

        expect(seen).to.have.lengthOf(1)
        expect(seen[0]).to.include('getTable: expected stack size')
    })
})
