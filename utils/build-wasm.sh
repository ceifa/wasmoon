#!/bin/bash -e
cd $(dirname $0)
mkdir -p ../build/memory-node ../build/host ../build/none

LUA_SRC="$(ls ../lua/*.c | grep -v "luac.c" | grep -v "lua.c" | tr "\n" " ") ../src/native/wasmoon.c"

if [ "$1" == "dev" ];
then
    # With assertions the filesystem glues export strerror for their error messages, and every glue
    # has to export it for them all to share one wasm.
    extension=(-O0 -g3 -s ASSERTIONS=1 -s SAFE_HEAP=1 -s STACK_OVERFLOW_CHECK=2 -Wl,--export=strerror)
    FS_CLOSURE=()
    NONE_CLOSURE=()
    # Under ASSERTIONS=1 Emscripten checks the runtime environment against ENVIRONMENT, so keep the
    # wider lists in dev builds. In release, LuaModule passes instantiateWasm and stdio directly, so
    # the web glue works in workers too and the no-filesystem glue works in Node as well.
    WEB_ENV="web,worker"
    NONE_ENV="web,worker,node"
else
    extension=(-Oz -DLUA_USE_JUMPTABLE=0 -s BINARYEN_EXTRA_PASSES=gufa-optimizing,reorder-functions,reorder-locals,converge)
    # Closure SIMPLE optimizes the filesystem glues without renaming FS/PATH methods or option keys
    # exposed through runtime.filesystem. The no-filesystem glue exposes no JS structs, so ADVANCED
    # Closure (--closure 1) is safe there.
    FS_CLOSURE=(--closure 1 --closure-args="--compilation_level=SIMPLE")
    NONE_CLOSURE=(--closure 1)
    WEB_ENV="web"
    NONE_ENV="web"
fi

# What the JS side reaches into on every glue. The filesystem glues add FS and PATH, and the Node
# memory glue adds NODEFS for mounts.
RUNTIME_METHODS="'addFunction', 'removeFunction', 'ENV', 'getValue', 'setValue', 'lengthBytesUTF8', \
    'stringToUTF8', 'stringToNewUTF8', 'stringToUTF8OnStack', 'stackSave', 'stackRestore', \
    'UTF8ToString', 'HEAPU8', 'HEAPU32'"
# The wasm is never fetched by the glue: LuaModule compiles it and hands it over through instantiateWasm.
INCOMING_API="'instantiateWasm', 'preRun', 'printErr'"

# Everything that is not about the filesystem, shared by all four glues below so they can share
# one `glue.wasm`.
COMMON=(
    -s WASM=1
    -s SUPPORT_LONGJMP=wasm
    -I../lua
    # Hooks Lua's resume without a change to its sources; see the header.
    -include ../src/native/wasmoon.h
    "${extension[@]}"
    -s MODULARIZE=1
    -s ALLOW_TABLE_GROWTH=1
    -s EXPORT_NAME="initWasmModule"
    -s ALLOW_MEMORY_GROWTH=1
    -s STRICT=1
    -s EXPORT_ES6=1
    -s MALLOC=emmalloc
    -s STACK_SIZE=1MB
    # The heap starts small and grows on demand (ALLOW_MEMORY_GROWTH below): a fresh state is
    # around 20 KB and a hello world never grows, while the 16 MB default was almost entirely
    # untouched address space that every heap snapshot and memory profile still counted.
    # Growing is cheap here (twelve 20% steps from 2 to 18 MB measure well under a millisecond),
    # and the JS side never caches a heap view across a call that can grow it.
    -s INITIAL_HEAP=1MB
    # The Lua C API and the functions of src/native/wasmoon.c, as listed by create-bindings.js from
    # the headers. build-wasm.js runs it ahead of this script.
    -s EXPORTED_FUNCTIONS=@../build/exported-functions.json
)

FILESYSTEM_COMMON=(
    -s DEFAULT_LIBRARY_FUNCS_TO_INCLUDE="['\$FS_mkdirTree', '\$PATH', '\$PATH_FS']"
    -s INCOMING_MODULE_JS_API="[$INCOMING_API]"
)
# The engines package.json promises, so the glues carry no fallbacks for older ones. Applied per
# environment so emcc does not warn about unused version floors.
BROWSERS=(
    -s MIN_CHROME_VERSION=134
    -s MIN_FIREFOX_VERSION=138
    -s MIN_SAFARI_VERSION=260000
)
NODE_VERSION=(
    -s MIN_NODE_VERSION=260000
)
NONE_VERSIONS=("${BROWSERS[@]}")
if [ "$1" == "dev" ];
then
    NONE_VERSIONS+=("${NODE_VERSION[@]}")
fi

# The default in-memory filesystem glue for the web. Carries only MEMFS and no Node or NODEFS code,
# so browser downloads and bundles stay free of both.
emcc "${COMMON[@]}" \
    "${FILESYSTEM_COMMON[@]}" \
    "${BROWSERS[@]}" \
    "${FS_CLOSURE[@]}" \
    -s EXPORTED_RUNTIME_METHODS="[$RUNTIME_METHODS, 'FS', 'PATH']" \
    -s ENVIRONMENT="$WEB_ENV" \
    -o ../build/glue.js \
    ${LUA_SRC}

# The in-memory filesystem glue for Node. Adds -lnodefs.js so a host directory can be mounted into
# it (LuaModuleOptions `mounts`). Stubbed out in package.json's `browser` field.
emcc "${COMMON[@]}" \
    "${FILESYSTEM_COMMON[@]}" \
    "${NODE_VERSION[@]}" \
    "${FS_CLOSURE[@]}" \
    -s EXPORTED_RUNTIME_METHODS="[$RUNTIME_METHODS, 'FS', 'NODEFS', 'PATH']" \
    -lnodefs.js \
    -s ENVIRONMENT="node" \
    -o ../build/memory-node/glue.js \
    ${LUA_SRC}

# The glue for `filesystem: 'host'`, which Emscripten only supports under Node. NODERAWFS forwards
# every file operation straight to node:fs, so paths, the working directory, symlinks and
# permissions are the host's rather than a mirror of them. NODE_HOST_ENV stays off so the
# environment is still whatever LuaModuleOptions `env` says, as it is in the default glue.
emcc "${COMMON[@]}" \
    "${FILESYSTEM_COMMON[@]}" \
    "${NODE_VERSION[@]}" \
    "${FS_CLOSURE[@]}" \
    -s EXPORTED_RUNTIME_METHODS="[$RUNTIME_METHODS, 'FS', 'PATH']" \
    -s NODERAWFS=1 \
    -s NODE_HOST_ENV=0 \
    -s ENVIRONMENT="node" \
    -o ../build/host/glue.js \
    ${LUA_SRC}

# The glue for `fs: 'none'`, with no filesystem at all: a third of the size of the default one,
# since Emscripten's FS is most of that. The file syscalls fail and stdio goes straight to the
# LuaModuleOptions callbacks, both through no-filesystem.js.
emcc "${COMMON[@]}" \
    "${NONE_VERSIONS[@]}" \
    "${NONE_CLOSURE[@]}" \
    -s FILESYSTEM=0 \
    -s EXPORTED_RUNTIME_METHODS="[$RUNTIME_METHODS]" \
    -s INCOMING_MODULE_JS_API="[$INCOMING_API, 'stdin', 'stdout', 'stderr']" \
    --js-library no-filesystem.js \
    -s ENVIRONMENT="$NONE_ENV" \
    -o ../build/none/glue.js \
    ${LUA_SRC}

# The glues are the same wasm with a different filesystem bolted on in JS, which is what lets the
# package ship one binary and pick a glue at load time. Checked rather than assumed, because a
# divergence would otherwise surface as a corrupt module for the users of one glue only.
for glue in memory-node host none; do
    if ! cmp -s ../build/glue.wasm ../build/$glue/glue.wasm; then
        echo "build-wasm: the $glue glue produced a different glue.wasm, so the glues cannot share one binary" >&2
        exit 1
    fi
    # Dropped so only one copy is published; each glue resolves 'glue.wasm' next to itself, and the
    # bundle puts all of them in dist/ beside the shared binary.
    rm ../build/$glue/glue.wasm
done
