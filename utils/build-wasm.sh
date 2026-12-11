#!/bin/bash -e
cd $(dirname $0)
mkdir -p ../build/memory-node ../build/host ../build/none

LUA_SRC="$(ls ../lua/*.c | grep -v "luac.c" | grep -v "lua.c" | tr "\n" " ") ../src/native/wasmoon.c"

if [ "$1" == "dev" ];
then
    # With assertions the filesystem glues export strerror, and all glues must match to share one wasm.
    extension=(-O0 -g3 -s ASSERTIONS=1 -s SAFE_HEAP=1 -s STACK_OVERFLOW_CHECK=2 -Wl,--export=strerror)
    FS_CLOSURE=()
    NONE_CLOSURE=()
    # ASSERTIONS=1 checks the runtime environment against ENVIRONMENT. Release needs no wider lists:
    # LuaModule passes instantiateWasm and stdio, so the web glue runs in workers, the none glue in Node.
    WEB_ENV="web,worker"
    NONE_ENV="web,worker,node"
else
    extension=(-Oz -DLUA_USE_JUMPTABLE=0 -s BINARYEN_EXTRA_PASSES=gufa-optimizing,reorder-functions,reorder-locals,converge)
    # SIMPLE for the filesystem glues so FS/PATH methods and option keys exposed through
    # runtime.filesystem keep their names. The none glue exposes no JS structs, so ADVANCED is safe.
    FS_CLOSURE=(--closure 1 --closure-args="--compilation_level=SIMPLE")
    NONE_CLOSURE=(--closure 1)
    WEB_ENV="web"
    NONE_ENV="web"
fi

RUNTIME_METHODS="'addFunction', 'removeFunction', 'ENV', 'getValue', 'setValue', 'lengthBytesUTF8', \
    'stringToUTF8', 'stringToNewUTF8', 'stringToUTF8OnStack', 'stackSave', 'stackRestore', \
    'UTF8ToString', 'HEAPU8', 'HEAPU32'"
# The glue never fetches the wasm: LuaModule compiles it and passes it through instantiateWasm.
INCOMING_API="'instantiateWasm', 'preRun', 'printErr'"

# Shared by all four glues so they produce the same glue.wasm.
COMMON=(
    -s WASM=1
    -s SUPPORT_LONGJMP=wasm
    -I../lua
    "${extension[@]}"
    -s MODULARIZE=1
    -s ALLOW_TABLE_GROWTH=1
    -s EXPORT_NAME="initWasmModule"
    -s ALLOW_MEMORY_GROWTH=1
    -s STRICT=1
    -s EXPORT_ES6=1
    -s MALLOC=emmalloc
    -s STACK_SIZE=1MB
    # A fresh state is around 20 KB, and the 16 MB default was untouched space that heap snapshots
    # still counted. Growing is cheap (under 1 ms from 2 to 18 MB), and the JS side never caches a
    # heap view across a call that can grow it.
    -s INITIAL_HEAP=1MB
    # Written by create-bindings.js, which build-wasm.js runs before this script.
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

# Default web glue: MEMFS only, so browser downloads and bundles carry no Node or NODEFS code.
emcc "${COMMON[@]}" \
    "${FILESYSTEM_COMMON[@]}" \
    "${BROWSERS[@]}" \
    "${FS_CLOSURE[@]}" \
    -s EXPORTED_RUNTIME_METHODS="[$RUNTIME_METHODS, 'FS', 'PATH']" \
    -s ENVIRONMENT="$WEB_ENV" \
    -o ../build/glue.js \
    ${LUA_SRC}

# In-memory glue for Node, with NODEFS for `mounts`. Stubbed out in package.json's `browser` field.
emcc "${COMMON[@]}" \
    "${FILESYSTEM_COMMON[@]}" \
    "${NODE_VERSION[@]}" \
    "${FS_CLOSURE[@]}" \
    -s EXPORTED_RUNTIME_METHODS="[$RUNTIME_METHODS, 'FS', 'NODEFS', 'PATH']" \
    -lnodefs.js \
    -s ENVIRONMENT="node" \
    -o ../build/memory-node/glue.js \
    ${LUA_SRC}

# `fs: 'host'` glue (NODERAWFS, Node only). NODE_HOST_ENV stays off so the environment is still
# whatever the `env` option says.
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

# `fs: 'none'` glue: no filesystem, a third of the default glue's size.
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

# The package ships one wasm for all glues; a divergence would otherwise surface as a corrupt module
# for the users of one glue only.
for glue in memory-node host none; do
    if ! cmp -s ../build/glue.wasm ../build/$glue/glue.wasm; then
        echo "build-wasm: the $glue glue produced a different glue.wasm, so the glues cannot share one binary" >&2
        exit 1
    fi
    # Only one copy is published: every glue ends up in dist/ beside the shared glue.wasm.
    rm ../build/$glue/glue.wasm
done
