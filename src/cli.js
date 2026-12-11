#!/usr/bin/env node
// Built into dist/ next to the library, which it reaches by the package's own name so the entry
// point is whatever package.json exports rather than a path fixed here.
import { LuaRuntime, LuaReturn, LuaType, LUA_MULTRET, LuaError } from 'wasmoon'
import pkg from '../package.json' with { type: 'json' }
import fs from 'node:fs'
import readline from 'node:readline'

// Prefixes diagnostics, the way the standalone interpreter prefixes them with its own argv[0].
const PROGNAME = 'wasmoon'

/** An argument the interpreter could not make sense of, which is reported with the usage text. */
class UsageError extends Error {}

function printUsage() {
    // Diagnostics go to stderr, as they do in the reference implementation, so a caller piping the
    // interpreter's output never has to filter them out.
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

/**
 * @param argv the interpreter name followed by its arguments, mirroring the reference
 * interpreter's argv so `arg` can be built with the same offsets.
 */
function parseArgs(argv) {
    // -e, -l and -W all run in the order they were given, so they share one list.
    const actions = []
    let forceInteractive = false
    let showVersion = false
    let ignoreEnv = false
    // Index into argv of the script name, or 0 for no script, as in the reference implementation.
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
            // Whatever follows is the script, even when it looks like an option.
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

// os.exit unwinds by throwing rather than returning, so its status has to be picked back up here.
const isExitStatus = (err) => Boolean(err) && err.name === 'ExitStatus' && typeof err.status === 'number'

/**
 * Reports the way the reference implementation does: the message goes to stderr behind the program
 * name, and the interpreter stops with a failing status.
 */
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

/**
 * Reads lines from the terminal for Lua's own io.read, which cannot share process.stdin with the
 * REPL: an open readline interface holds it in flowing mode and would steal the bytes io.read is
 * after. Owns the interface too, so the two take turns rather than listening at once.
 */
function createTerminalInput() {
    // When running interactively, process.stdin is used by readline.
    // To allow Lua’s io.read to work (even in interactive mode), we open
    // a separate file descriptor to the terminal (e.g. '/dev/tty' on Unix).
    let inputFD = 0
    if (process.stdin.isTTY) {
        try {
            inputFD = fs.openSync('/dev/tty', 'r')
        } catch {
            // If opening /dev/tty fails (or on non-Unix systems), fallback to fd 0.
            inputFD = 0
        }
    }

    // Created only for the REPL: an open interface also keeps the process alive after a script is done.
    let rl = null

    // Bytes read past the end of a line: a single read can return more than one line, and dropping
    // the remainder would lose input.
    const inputChunk = Buffer.alloc(1024)
    let pendingLength = 0
    let pendingOffset = 0
    // Set when a line ended on CR, so the LF of a CRLF pair doesn't start an empty line.
    let skipLineFeed = false

    // Reading ahead in raw mode would strand whatever the user typed past the end of the line in here,
    // where the REPL (which reads process.stdin) can never see it.
    const refillInputChunk = (isRaw) => {
        try {
            pendingLength = fs.readSync(inputFD, inputChunk, 0, isRaw ? 1 : inputChunk.length)
        } catch (err) {
            // Both mean "nothing more right now", which for a blocking read is the end of the input.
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

            // Raw mode is what the REPL puts the terminal in, and it comes with no echo and no
            // line editing, so both have to be done by hand. Any other input already has them.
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
                    // Erase a whole character rather than a single byte, or a multi byte one would
                    // be left as an invalid sequence.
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
                        // A character whose remaining bytes are still on their way would flash as a
                        // replacement character, so leave it for the next redraw.
                        if (!echo.endsWith('�')) {
                            process.stdout.write(`\x1b[2K\x1b[0G${echo}`)
                        }
                    }
                }
            }

            const content = Buffer.from(line).toString('utf8')
            // Lua looks for the line break to know the line is complete, and reading raw mode
            // input stripped it. Adding one at the end of the input would invent a line that
            // isn't there.
            return terminated ? `${content}\n` : content
        } catch (err) {
            // the error will not be thrown to the top, its better to log it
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
    // Bypass result verification for interactive mode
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
            // try to load (compile) it first as an expression (return <line>) and second as a statement
            const loaded = loadcode(`return ${line}`) || loadcode(line)
            if (!loaded) {
                // Failed to parse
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
        // os.exit inside the REPL leaves the interface holding stdin open, which would keep the
        // process alive long after the code it was running asked to end it.
        rl.close()
        process.stdin.pause()
    }
}

/**
 * Builds the global 'arg' the way 'createargtable' does, aligned on the script name so it sits at
 * index 0, the arguments meant for it at positive indices and everything that came before it at
 * negative ones. Filled through the raw bindings because no JS value maps to those indices.
 */
function setArgTable(state, argv, scriptIndex) {
    const { module, address } = state

    module.lua_createtable(address, Math.max(argv.length - scriptIndex - 1, 0), scriptIndex + 1)
    for (let i = 0; i < argv.length; i++) {
        module.lua_pushstring(address, argv[i])
        module.lua_rawseti(address, -2, BigInt(i - scriptIndex))
    }
    module.lua_setglobal(address, 'arg')
}

/**
 * Runs `globname = require(modname)` for a '-l' option, entirely inside Lua so the global ends up
 * holding the very table 'package.loaded' has rather than a copy of it.
 */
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
        // An interpreter is expected to see the files the shell that started it sees.
        fs: 'host',
        stdin: terminal.readLine,
    })

    const state = lua.createState()

    // Unlike the other options, -v does not stop the interpreter: the reference implementation
    // prints the version and carries on with whatever else was asked for.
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
    // Only a named script is called with arguments. Stdin falling in as the program when nothing
    // else was named is run bare, as the reference implementation runs it.
    const scriptArgs = hasScript ? argv.slice(scriptIndex + 1) : []

    // doString and doFile call the chunk with no arguments, and the reference implementation hands
    // the script everything in 'arg', so the chunk is loaded and resumed here instead. A thread of
    // its own is what those two do as well, and it is what lets the script await.
    const runScript = async (load) => {
        // newThread leaves the thread on the state's stack, which is what keeps it from being
        // collected while it runs.
        const stackTop = state.getTop()
        const thread = state.newThread()
        try {
            load(thread)
            for (const scriptArg of scriptArgs) {
                thread.pushValue(scriptArg)
            }
            await thread.run(scriptArgs.length)
        } catch (error) {
            // What the failed script left to be closed, which the pcall of the reference
            // implementation closes on its way out. The reset reports the script's error again.
            try {
                thread.resetThread()
            } catch {}
            throw error
        } finally {
            thread.close()
            state.setTop(stackTop)
        }
    }

    // Reading stdin to EOF and loading it as one chunk is what 'luaL_loadfile(L, NULL)' does.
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
        // Nothing to run was named, so stdin is the program. On a terminal that means the REPL,
        // and anywhere else it is a script read to EOF.
        if (isTTY) {
            await repl(lua, state, terminal)
        } else {
            await runStdin()
        }
    }
}

try {
    // The interpreter's own argv, the first entry being its name, so 'arg' can be built with the
    // same offsets the reference implementation uses.
    await run(parseArgs([process.argv[1], ...process.argv.slice(2)]))
} catch (err) {
    if (isExitStatus(err)) {
        process.exitCode = err.status
    } else {
        reportError(err)
        process.exitCode = 1
    }
}
