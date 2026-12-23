#!/bin/sh
# rustc invokes the linker as a C compiler driver; hand clang the fastest available linker.
cc=${CC:-clang}
command -v "$cc" >/dev/null 2>&1 || cc=cc
if command -v mold >/dev/null 2>&1; then exec "$cc" -fuse-ld="$(command -v mold)" "$@"; fi
if command -v ld.lld >/dev/null 2>&1; then exec "$cc" -fuse-ld="$(command -v ld.lld)" "$@"; fi
sysroot=$(rustc --print sysroot)
host=$(rustc -vV | sed -n 's/^host: //p')
lld="$sysroot/lib/rustlib/$host/bin/gcc-ld/ld.lld"
if [ -x "$lld" ]; then exec "$cc" -fuse-ld="$lld" "$@"; fi
exec "$cc" "$@"
