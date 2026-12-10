#!/usr/bin/env xonsh
# Build the Numbat WebAssembly bindings from a pinned sharkdp/numbat checkout.
#
# Output: src/wasm/pkg/{numbat_wasm.js, numbat_wasm_bg.wasm, numbat_wasm.d.ts}, which the esbuild 
# bundle inlines. Nothing generated is committed — this runs as part of `make build` / `make dev`.
#
# Requirements: a Rust toolchain that can target wasm32-unknown-unknown, a matching `wasm-bindgen` 
# CLI, and network access to github.com and crates.io. The Nix devshell (`nix develop`, or any 
# `make` target) supplies all of these, including `wasm-opt`. Outside it, `rust-toolchain.toml` pins
# the equivalent toolchain for rustup, and a missing `wasm-bindgen` is installed via cargo.
#
# Environment:
#   REQUIRE_WASM_OPT=0  write an unoptimized (~3x larger) wasm rather than failing when binaryen is
#                       missing. Only useful for a local experiment; what this script writes is
#                       committed, and a release ships those bytes as they are.

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

# Abort the whole script if any subprocess command fails (like `set -e`).
$XONSH_SUBPROC_CMD_RAISE_ERROR = True

NUMBAT_TAG = "v1.23.0"
NUMBAT_REPO = "https://github.com/sharkdp/numbat.git"

# rustup installs cargo/rustc/wasm-bindgen shims here, and a non-interactive `nix develop --command` 
# may not add it to PATH. Append rather than prepend: prepending lets a contributor's rustup shims 
# shadow the devshell's pinned toolchain, so the build silently stops being the one the flake
# describes.
cargo_home = Path($CARGO_HOME if "CARGO_HOME" in ${...} else str(Path.home() / ".cargo"))
cargo_bin = cargo_home / "bin"
if str(cargo_bin) not in $PATH:
    $PATH.append(str(cargo_bin))

# Resolve paths relative to this script (scripts/ lives in the plugin root).
try:
    script_dir = Path(__file__).resolve().parent
except NameError:
    script_dir = Path.cwd() / "scripts"
plugin_dir = script_dir.parent
build_dir = plugin_dir / ".build" / "numbat"
wasm_crate = build_dir / "numbat-wasm"
out_dir = plugin_dir / "src" / "wasm" / "pkg"

# Two stamps, so each directory describes what it actually holds. The source stamp decides whether
# the checkout must be refetched; the output stamp decides whether there is anything to do at all. 
# Both are written only after the step they describe succeeds, so an interrupted run never claims to
# be up to date.
src_tag_file = build_dir / ".numbat-tag"
out_tag_file = out_dir / ".numbat-tag"

def stamped(path):
    return path.read_text().strip() if path.exists() else None

# Skip if the bindings were already built from the pinned tag (delete src/wasm/pkg to force a
# rebuild).
if (out_dir / "numbat_wasm_bg.wasm").exists() and stamped(out_tag_file) == NUMBAT_TAG:
    print(f"numbat-wasm already built for {NUMBAT_TAG}; skipping.")
    sys.exit(0)

# 1. Fetch the pinned Numbat source. Gate this on the source stamp, not merely on the directory 
#    existing: bumping NUMBAT_TAG must refetch, or the old sources get rebuilt and stamped with the 
#    new tag.
(plugin_dir / ".build").mkdir(parents=True, exist_ok=True)
if stamped(src_tag_file) != NUMBAT_TAG or not wasm_crate.exists():
    print(f"Cloning numbat {NUMBAT_TAG}...")
    if build_dir.exists():
        shutil.rmtree(build_dir)
    git clone --depth 1 --branch @(NUMBAT_TAG) @(NUMBAT_REPO) @(str(build_dir))
    src_tag_file.write_text(NUMBAT_TAG + "\n")

# 2. Ensure the wasm target. Only rustup toolchains need this; the devshell's rustc already ships
#    the wasm32 std, and rustup may not be installed at all.
if shutil.which("rustup"):
    subprocess.run(["rustup", "target", "add", "wasm32-unknown-unknown"], check=False)

# 3. Compile the crate to wasm. `--locked` holds the build to the lockfile the tag was published
#    with, so the output depends on NUMBAT_TAG alone. The flags are scoped to this one command:
#    setting them process-wide leaks into the `cargo install` below, which builds a host binary that
#    must not see them.
#
#    `--remap-path-prefix` rewrites the two roots whose absolute paths rustc otherwise bakes into
#    panic messages and debug info — the numbat checkout and the registry every dependency is
#    unpacked into. Without it the binary names every source file by its full path on the machine
#    that built it, which matters here for two reasons: `src/wasm/pkg` is committed to a public
#    repository, so those paths would publish the builder's home directory, and they are the largest
#    single reason two machines do not produce the same bytes for the same tag.
#
#    CARGO_ENCODED_RUSTFLAGS rather than RUSTFLAGS because cargo splits the latter on whitespace,
#    which would corrupt any of these paths containing a space. Each \x1f-separated element is one
#    argument, so `--cfg` and its value are separate entries — exactly the split RUSTFLAGS was
#    relying on.
rustflags = "\x1f".join([
    "--cfg",
    'getrandom_backend="wasm_js"',
    f"--remap-path-prefix={build_dir}=/numbat",
    f"--remap-path-prefix={cargo_home}=/cargo",
])
print(f"Compiling numbat-wasm ({NUMBAT_TAG}) for wasm32-unknown-unknown...")
with ${...}.swap(CARGO_ENCODED_RUSTFLAGS=rustflags):
    cargo build --release --locked --target wasm32-unknown-unknown --manifest-path @(str(wasm_crate / "Cargo.toml"))

# 4. Ensure a wasm-bindgen CLI matching the crate's wasm-bindgen version. The generated glue is 
#    version-locked to the CLI that emitted it, so a mismatch produces bindings that fail at
#    instantiation rather than at build time.
lock = wasm_crate / "Cargo.lock"
if not lock.exists():
    lock = build_dir / "Cargo.lock"
needed = None
lock_lines = lock.read_text().splitlines()
for idx, line in enumerate(lock_lines):
    if line.strip() == 'name = "wasm-bindgen"':
        for probe in lock_lines[idx + 1:idx + 3]:
            if probe.strip().startswith("version"):
                needed = probe.split('"')[1]
        break

have = ""
if shutil.which("wasm-bindgen"):
    have = $(wasm-bindgen --version).split()[1]
if needed and have != needed:
    print(f"Installing wasm-bindgen-cli {needed} (current: {have or 'none'})...")
    cargo install wasm-bindgen-cli --version @(needed) --locked

# 5. Generate the web bindings.
print("Generating JS bindings...")
if out_dir.exists():
    shutil.rmtree(out_dir)
out_dir.mkdir(parents=True, exist_ok=True)
wasm_file = wasm_crate / "target" / "wasm32-unknown-unknown" / "release" / "numbat_wasm.wasm"
wasm-bindgen --target web --out-dir @(str(out_dir)) --out-name numbat_wasm @(str(wasm_file))

# The generated `*_bg.wasm.d.ts` types the wasm as a module and conflicts with our esbuild `binary`
# loader (which yields a Uint8Array). Remove it so the ambient `*.wasm` declaration in src/wasm.d.ts
# applies.
(out_dir / "numbat_wasm_bg.wasm.d.ts").unlink(missing_ok=True)

# The glue needs four edits. The first two are for the same reason the declarations below are
# edited: the glue is committed, so it is read by tools that are not ours. The third makes the reset
# hook safe, and the fourth removes a fallback the bundle cannot use.
#
#  * wasm-bindgen reaches WebCrypto as `globalThis.crypto`, in the shim behind `getrandom`.
#    Obsidian's plugin review rejects `globalThis` wherever it appears, on the grounds that a plugin
#    wanting the global object wants `window` or `activeWindow` so that it keeps working in a popout
#    window. Neither applies here — this file is loaded by the worker, where there is no window at
#    all — but the check does not know that, so the qualifier is dropped rather than swapped: bare
#    `crypto` names the same object in a worker, in a window and under node, and this file is
#    loaded in all three (the integration suite imports it directly). `self` would have been the
#    idiomatic worker spelling, and is what src/interpreter/worker/globals.ts uses, but node does
#    not define it.
#
#    Both checks are failures rather than no-ops. A generator that stops emitting the access has
#    made the rewrite dead, and one that reaches for `globalThis` somewhere new needs a person to
#    decide the spelling — neither should be discovered by Obsidian's reviewer.
#  * A reset hook: after a Rust panic the wasm instance is unreliable, so the plugin reinitializes
#    it. wasm-bindgen's `init` refuses to re-run once `wasm` is set, so expose a function (in the
#    module scope) that clears it, letting the next `init()` build a fresh instance.
#  * Finalizers tied to an instance. Every wrapper class (`Numbat`, `CommandResult`,
#    `InterpreterOutput`) registers its pointer with a `FinalizationRegistry` whose callback frees
#    it through whatever `wasm` is current when the callback runs. A reset drops the handles it
#    held without freeing them, so their callbacks run after the reset. If no new instance exists
#    yet, `wasm` is `undefined` and the callback throws an uncaught TypeError. If one does exist,
#    the callback frees a pointer from the old heap inside the new one and silently corrupts it.
#    Each registration therefore records the generation it was made in, which the reset hook
#    advances, and a callback from an earlier generation does nothing. This uses a counter rather
#    than the exports object itself because a stored exports object would keep the old instance's
#    linear memory alive until every one of its handles had been collected.
#
#    Every rewrite is checked by count. A generator that changes the shape of either the callback
#    or the registration would otherwise leave some classes unguarded, and nothing would show it
#    until a reset.
#  * No default module location. When `init()` is called without the module, wasm-bindgen fetches
#    `numbat_wasm_bg.wasm` from a URL relative to `import.meta.url`. The plugin always passes the
#    inlined bytes, and the bundle is CommonJS, where esbuild empties `import.meta` and warns that
#    it has done so. The fallback is replaced with an error, so that a caller who forgets the
#    module learns why, and esbuild's warning stays meaningful for any other use.
glue = out_dir / "numbat_wasm.js"
js, crypto_rewritten = re.subn(r"\bglobalThis\.crypto\b", "crypto", glue.read_text())
if crypto_rewritten == 0:
    sys.exit(
        "numbat_wasm.js no longer reaches `globalThis.crypto`; drop the rewrite in this script."
    )
if "globalThis" in js:
    sys.exit(
        "numbat_wasm.js reaches `globalThis` somewhere new; pick a spelling for it in this script."
    )
js, declared = re.subn(r"^let wasm;$", "let wasm;\nlet numbatGeneration = 0;", js, flags=re.MULTILINE)
if declared != 1:
    sys.exit(f"numbat_wasm.js declares `let wasm;` {declared} times; expected exactly once.")
js, guarded = re.subn(
    r"new FinalizationRegistry\(ptr => wasm\.(\w+)\(ptr >>> 0, 1\)\)",
    r"new FinalizationRegistry(held => { if (held.generation === numbatGeneration) wasm.\1(held.ptr >>> 0, 1); })",
    js,
)
js, registered = re.subn(
    r"(\w+Finalization)\.register\((\w+), \2\.__wbg_ptr, \2\)",
    r"\1.register(\2, { ptr: \2.__wbg_ptr, generation: numbatGeneration }, \2)",
    js,
)
if guarded == 0 or registered < guarded:
    sys.exit(
        f"numbat_wasm.js has {guarded} rewritten finalizers and {registered} rewritten registrations; "
        + "the generator's finalization shape has changed, so update the rewrite in this script."
    )
if "FinalizationRegistry(ptr" in js or re.search(r"\.register\(\w+, \w+\.__wbg_ptr,", js):
    sys.exit("numbat_wasm.js has a finalizer or registration the generation rewrite did not reach.")
js, located = re.subn(
    r"module_or_path = new URL\('numbat_wasm_bg\.wasm', import\.meta\.url\);",
    "throw new Error('numbat_wasm: pass the module to init(); there is no default location in the bundle');",
    js,
)
if located != 1 or "import.meta" in js:
    sys.exit(
        f"numbat_wasm.js has {located} default-location fallbacks to rewrite and expected exactly one, "
        + "with no other `import.meta`; update the rewrite in this script."
    )
glue.write_text(
    js + "\nexport function __numbat_reset() { wasm = undefined; numbatGeneration += 1; }\n"
)

# The declarations need four edits, all of them about the fact that this file is committed and so
# gets linted by tools that are not ours.
#
#  * wasm-bindgen opens them with blanket `/* tslint:disable */` and `/* eslint-disable */`. This
#    repository's ESLint ignores src/wasm outright, but Obsidian's plugin review runs its own config
#    over the committed tree, where a rule-less, undescribed, never-re-enabled disable is an error —
#    and so is suppressing the rules it covers.
#  * Those disables existed to hide the `any`s the generator emits for values it cannot describe.
#    Widening them to `unknown` removes the reason for the suppression rather than the evidence of
#    it, and costs nothing: every consumer in src/ already narrows these (`as unknown`,
#    `as unknown[]`), `help()` is never called at all, and the low-level `InitOutput` interface the
#    `=> any` pair lives on is not referenced anywhere outside this file.
#  * `Numbat::new` reaches TypeScript as `static new(...): Numbat`, which `no-misused-new` rejects
#    outright — the rule matches a class method named `new` returning its own class, with no option
#    to permit it. Declaring the same thing as a function-valued static property is exactly as
#    accurate (a static method *is* a property holding a function; neither overloading nor method
#    bivariance is in play here) and leaves the runtime name alone, so `Numbat.new(...)` still
#    matches the Rust API that every call site and Numbat's own documentation are written against.
#    Renaming it would have meant the opposite trade: a lint-clean file that no longer describes
#    upstream.
#  * The reset hook declared below, matching the one appended to the glue above.
glue_dts = out_dir / "numbat_wasm.d.ts"
dts = glue_dts.read_text()
dts = re.sub(r"^/\* (?:tslint:disable|eslint-disable) \*/\n", "", dts, flags=re.MULTILINE)
dts = dts.replace(": any", ": unknown").replace("=> any", "=> unknown")
dts = re.sub(r"^(\s*)static new(\(.*\)): (\w+);$", r"\1static new: \2 => \3;", dts, flags=re.MULTILINE)
glue_dts.write_text(dts + "\nexport function __numbat_reset(): void;\n")

# 6. Shrink the binary. This is worth roughly 3x on the bundle, and skipping it is a failure rather
#    than a line of output nobody reads: the output directory is committed and a release ships it
#    verbatim, so an unoptimized build here is an unoptimized build in everybody's vault. The
#    devshell provides binaryen, so the only way to reach the opt-out is to have gone looking for it.
bg_wasm = out_dir / "numbat_wasm_bg.wasm"
if shutil.which("wasm-opt"):
    print("Optimizing with wasm-opt...")
    wasm-opt -Oz -o @(str(bg_wasm)) @(str(bg_wasm))
elif os.environ.get("REQUIRE_WASM_OPT", "1") != "0":
    sys.exit(
        "wasm-opt (binaryen) is not on PATH, and these bindings are committed as-is.\n"
        "Build inside the devshell (any `make` target does this), or set REQUIRE_WASM_OPT=0 to\n"
        "accept a wasm roughly three times larger than the one that should ship."
    )
else:
    print("wasm-opt (binaryen) not found; writing an unoptimized wasm (REQUIRE_WASM_OPT=0).")

# Stamp last: everything above succeeded, so the output really is this tag.
out_tag_file.write_text(NUMBAT_TAG + "\n")

print(f"Done: {out_dir} ({bg_wasm.stat().st_size // 1024} KiB)")
