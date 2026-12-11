#!/usr/bin/env node
// Imported by package name so the entry point is whatever package.json exports.
import { LuaRuntime, LuaReturn, LuaType, LUA_MULTRET, LuaError } from 'wasmoon'
import pkg from '../package.json' with { type: 'json' }
import fs from 'node:fs'
import readline from 'node:readline'

const PROGNAME = 'wasmoon'

class UsageError extends Error {}

function printUsage() {
    // stderr, as in lua.c, so piped output carries no diagnostics.
    console.error(
        `
usage: ${PROGNAME} [options] [script [args]]
Available options are:
  -e stat     execute string 'stat'
  -i          enter interactive mode after executing 'script'
  -l mod      require library 'mod' into global 'mod'
  -l g=mod    require library 'mod' into global 'g'
  -v          show version information
  -E          ignore environment variables
  -W          turn warnings on
  --          stop handling options
  -           stop handling options and execute stdin
`.trim(),
    )
}

function parseArgs(argv) {
    // -e, -l and -W run in command-line order, so they share one list.
    const actions = []
    let forceInteractive = false
    let showVersion = false
    let ignoreEnv = false
    // 0 means no script, as in lua.c.
    let scriptIndex = 0
    // A '-' script means stdin, unless it came after '--', which makes it an ordinary file name.
    let scriptIsStdin = false

    for (let i = 1; i < argv.length; i++) {
        const arg = argv[i]

        if (!arg.startsWith('-')) {
            scriptIndex = i
            break
        }

        if (arg === '-') {
            scriptIndex = i
            scriptIsStdin = true
            break
        }

        if (arg === '--') {
            scriptIndex = i + 1 < argv.length ? i + 1 : 0
            break
        }

        switch (arg) {
            case '-v':
                showVersion = true
                break
            case '-W':
                actions.push({ type: 'W' })
                break
            case '-E':
                ignoreEnv = true
                break
            case '-i':
                forceInteractive = true
                break
            case '-e':
            case '-l':
                i++
                if (i >= argv.length) {
                    throw new UsageError(`Missing argument after ${arg}`)
                }
                actions.push({ type: arg[1], value: argv[i] })
                break
            default:
                throw new UsageError(`unrecognized option: '${arg}'`)
        }
    }

    return { argv, actions, forceInteractive, showVersion, ignoreEnv, scriptIndex, scriptIsStdin }
}

// os.exit unwinds by throwing an ExitStatus instead of returning.
const isExitStatus = (err) => Boolean(err) && err.name === 'ExitStatus' && typeof err.status === 'number'

function reportError(err) {
    if (err instanceof UsageError) {
        console.error(err.message)
        printUsage()
        return
    }

    process.stderr.write(`${PROGNAME}: ${err instanceof LuaError ? err.luaMessage : (err?.message ?? String(err))}\n`)
    if (err instanceof LuaError && err.traceback) {
        process.stderr.write(`${err.traceback}\n`)
    }
}

// io.read cannot share process.stdin with the REPL: readline keeps it in flowing mode and would
// steal io.read's bytes. So io.read reads /dev/tty, and readline is paused while it does.
function createTerminalInput() {
    let inputFD = 0
    if (process.stdin.isTTY) {
        try {
            inputFD = fs.openSync('/dev/tty', 'r')
        } catch {
            inputFD = 0
        }
    }

    // Only created for the REPL: an open interface keeps the process alive.
    let rl = null

    // Kept across calls: one read can return more than one line.
    const inputChunk = Buffer.alloc(1024)
    let pendingLength = 0
    let pendingOffset = 0
    // Set when a line ended on CR, so the LF of a CRLF pair doesn't start an empty line.
    let skipLineFeed = false

    // One byte at a time in raw mode: reading ahead would strand typed input where the REPL can't see it.
    const refillInputChunk = (isRaw) => {
        try {
            pendingLength = fs.readSync(inputFD, inputChunk, 0, isRaw ? 1 : inputChunk.length)
        } catch (err) {
            // For a blocking read, both mean end of input.
            if (err.code !== 'EOF' && err.code !== 'EAGAIN') {
                throw err
            }
            pendingLength = 0
        }
        pendingOffset = 0
        return pendingLength > 0
    }

    const readLine = () => {
        try {
            if (rl && !rl.closed) {
                rl.pause()
            }

            // The REPL leaves the terminal in raw mode, so echo and line editing are done by hand.
            const isRaw = process.stdin.isRaw === true
            const line = []
            let terminated = false

            while (!terminated) {
                if (pendingOffset >= pendingLength && !refillInputChunk(isRaw)) {
                    break
                }

                const charcode = inputChunk[pendingOffset++]

                if (skipLineFeed) {
                    skipLineFeed = false
                    if (charcode === 10) {
                        continue
                    }
                }

                if (charcode === 10 || charcode === 13) {
                    skipLineFeed = charcode === 13
                    terminated = true
                } else if (isRaw && (charcode === 127 || charcode === 8)) {
                    // Erase a whole UTF-8 character, continuation bytes included.
                    while (line.length > 0 && (line[line.length - 1] & 0xc0) === 0x80) {
                        line.pop()
                    }
                    line.pop()
                } else {
                    line.push(charcode)
                }

                if (isRaw) {
                    if (terminated) {
                        process.stdout.write('\n')
                    } else {
                        const echo = Buffer.from(line).toString('utf8')
                        // A character still missing bytes would flash as U+FFFD.
                        if (!echo.endsWith('�')) {
                            process.stdout.write(`\x1b[2K\x1b[0G${echo}`)
                        }
                    }
                }
            }

            const content = Buffer.from(line).toString('utf8')
            // Lua needs the line break to see a complete line; adding one at EOF would invent a line.
            return terminated ? `${content}\n` : content
        } catch (err) {
            // Thrown from here, the error would never reach the top.
            console.error(err)
            return ''
        } finally {
            if (rl && !rl.closed) {
                rl.resume()
            }
        }
    }

    const openReadline = () => {
        rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
            terminal: true,
            removeHistoryDuplicates: true,
            prompt: '> ',
        })
        return rl
    }

    return { readLine, openReadline }
}

async function repl(lua, state, terminal) {
    // Raw load, so a parse error returns false instead of throwing.
    const loadcode = (code) => {
        state.setTop(0)
        return lua.module.luaL_loadstring(state.address, code) === LuaReturn.Ok
    }

    console.log(`Welcome to Wasmoon ${pkg.version} (${state.get('_VERSION')})`)
    console.log('Type Lua code and press Enter to execute. Ctrl+C to exit.\n')

    const rl = terminal.openReadline()

    try {
        rl.prompt()

        for await (const line of rl) {
            // As in lua.c: try it as an expression first, then as a statement.
            const loaded = loadcode(`return ${line}`) || loadcode(line)
            if (!loaded) {
                const err = state.getValue(-1, LuaType.String)
                console.log(err)
                rl.prompt()
                continue
            }

            const result = lua.module.lua_pcallk(state.address, 0, LUA_MULTRET, 0, 0, null)
            if (result === LuaReturn.Ok) {
                const count = state.getTop()
                if (count > 0) {
                    const returnValues = []
                    for (let i = 1; i <= count; i++) {
                        returnValues.push(state.indexToString(i))
                    }
                    console.log(...returnValues)
                }
            } else {
                console.log(state.getValue(-1, LuaType.String))
            }

            rl.prompt()
        }
    } finally {
        // After os.exit the interface would otherwise hold stdin open and keep the process alive.
        rl.close()
        process.stdin.pause()
    }
}

// As lua.c's createargtable: script name at 0, its arguments above, the interpreter and options at
// negative indices. Raw API because no JS value maps to those indices.
function setArgTable(state, argv, scriptIndex) {
    const { module, address } = state

    module.lua_createtable(address, Math.max(argv.length - scriptIndex - 1, 0), scriptIndex + 1)
    for (let i = 0; i < argv.length; i++) {
        module.lua_pushstring(address, argv[i])
        module.lua_rawseti(address, -2, BigInt(i - scriptIndex))
    }
    module.lua_setglobal(address, 'arg')
}

// Kept inside Lua so the global holds the table package.loaded has, not a copy.
function doLibrary(state, spec) {
    const { module, address } = state
    const separator = spec.indexOf('=')
    const global = separator === -1 ? spec : spec.slice(0, separator)
    const mod = separator === -1 ? spec : spec.slice(separator + 1)

    module.lua_getglobal(address, 'require')
    module.lua_pushstring(address, mod)
    state.assertOk(module.lua_pcallk(address, 1, 1, 0, 0, null))
    module.lua_setglobal(address, global)
}

async function run({ argv, actions, forceInteractive, showVersion, ignoreEnv, scriptIndex, scriptIsStdin }) {
    const terminal = createTerminalInput()

    const lua = await LuaRuntime.load({
        env: ignoreEnv ? undefined : process.env,
        // An interpreter is expected to see the shell's files.
        fs: 'host',
        stdin: terminal.readLine,
    })

    const state = lua.createState()

    // As in lua.c, -v does not stop the interpreter.
    if (showVersion) {
        console.log(`${PROGNAME} ${pkg.version} (${state.get('_VERSION')})`)
    }

    setArgTable(state, argv, scriptIndex)

    for (const action of actions) {
        switch (action.type) {
            case 'W':
                lua.module.lua_warning(state.address, '@on', 0)
                break
            case 'l':
                doLibrary(state, action.value)
                break
            case 'e':
                await state.doString(action.value, { name: '=(command line)' })
                break
        }
    }

    const hasScript = scriptIndex > 0
    const hasSnippet = actions.some((action) => action.type === 'e')
    // As in lua.c, stdin run because nothing else was named gets no arguments.
    const scriptArgs = hasScript ? argv.slice(scriptIndex + 1) : []

    // Not doString/doFile: they pass the chunk no arguments, and lua.c passes the script its args.
    // A thread of its own lets the script await.
    const runScript = async (load) => {
        // Left on the state's stack until the setTop below, which keeps it from being collected.
        const stackTop = state.getTop()
        const thread = state.newThread()
        try {
            load(thread)
            for (const scriptArg of scriptArgs) {
                thread.pushValue(scriptArg)
            }
            await thread.run(scriptArgs.length)
        } catch (error) {
            // Closes the failed script's to-be-closed variables, as lua.c's pcall would. It rethrows
            // the script's error, hence the empty catch.
            try {
                thread.resetThread()
            } catch {}
            throw error
        } finally {
            thread.close()
            state.setTop(stackTop)
        }
    }

    // Read to EOF as one chunk, like luaL_loadfile(L, NULL).
    const runStdin = () => runScript((thread) => thread.loadString(fs.readFileSync(0, 'utf-8'), { name: '=stdin' }))

    if (hasScript) {
        await (scriptIsStdin ? runStdin() : runScript((thread) => thread.loadFile(argv[scriptIndex])))
    }

    const isTTY = process.stdin.isTTY

    if (forceInteractive) {
        if (isTTY) {
            await repl(lua, state, terminal)
        }
    } else if (!hasScript && !hasSnippet && !showVersion) {
        if (isTTY) {
            await repl(lua, state, terminal)
        } else {
            await runStdin()
        }
    }
}

try {
    // Shaped like lua.c's argv, program name first, so 'arg' gets the same offsets.
    await run(parseArgs([process.argv[1], ...process.argv.slice(2)]))
} catch (err) {
    if (isExitStatus(err)) {
        process.exitCode = err.status
    } else {
        reportError(err)
        process.exitCode = 1
    }
}
