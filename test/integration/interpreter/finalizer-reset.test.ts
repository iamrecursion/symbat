// What a garbage-collected handle does after the wasm module has been reset.
//
// A file of its own for the same reason as instance-reset.test.ts: each case discards the module
// instance, and `node --test` runs each file in its own process.
//
// wasm-bindgen registers every wrapper object with a `FinalizationRegistry` that frees its pointer
// through whatever instance is current when the callback runs. `resetEngine` drops the handles it
// holds rather than freeing them, so their finalizers run after the reset. Unguarded, a finalizer
// that runs before the next instance exists throws `Cannot read properties of undefined (reading
// '__wbg_numbat_free')` as an uncaught error. The plugin reaches this state on every startup that
// evaluates on the main thread before the worker takes over. A finalizer that runs after the next
// instance exists frees a pointer from the old heap inside the new one. The glue's generation check
// (see scripts/build-wasm.xsh) makes both finalizers do nothing.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { loadNumbat, skip, wasmBase64 } from "../wasm-pkg.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/**
 * Collect garbage and give the finalizers a chance to run.
 *
 * V8 runs `FinalizationRegistry` callbacks in a task after the collection that found the target,
 * so each round yields to the event loop as well.
 */
async function collect(): Promise<void> {
  for (let round = 0; round < 10; round += 1) {
    gc();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

/**
 * Build a context and an output, use them, and drop them, returning only weak references to them
 * so the test can confirm that they were collected.
 */
function dropHandles(mod: any): WeakRef<object>[] {
  const context = mod.Numbat.new(true, true, mod.FormatType.Html);
  const result = context.interpret("1 m + 2 m");
  assert.equal(result.is_error, false);
  return [new WeakRef(context), new WeakRef(result)];
}

/**
 * Run `body` and return everything that escaped it as an uncaught exception, which is how a
 * finalizer that throws is reported.
 */
async function uncaughtDuring(body: () => Promise<void>): Promise<unknown[]> {
  const escaped: unknown[] = [];
  const listener = (error: unknown) => {
    escaped.push(error);
  };
  process.on("uncaughtException", listener);
  try {
    await body();
  } finally {
    process.off("uncaughtException", listener);
  }
  return escaped;
}

test("a handle collected after a reset is not freed", { skip }, async () => {
  const mod = await loadNumbat();
  const handles = dropHandles(mod);

  const escaped = await uncaughtDuring(async () => {
    mod.__numbat_reset();
    await collect();
  });

  assert.ok(handles.every((handle) => handle.deref() === undefined), "the dropped handles were never collected");
  assert.deepEqual(escaped, [], "a finalizer threw after the reset");
});

test("a handle collected after a reinitialization is not freed into the new instance", { skip }, async () => {
  const mod = await loadNumbat();
  const handles = dropHandles(mod);

  const escaped = await uncaughtDuring(async () => {
    mod.__numbat_reset();
    await mod.default({ module_or_path: Buffer.from(wasmBase64(), "base64") });
    await collect();
  });

  assert.ok(handles.every((handle) => handle.deref() === undefined), "the dropped handles were never collected");
  assert.deepEqual(escaped, [], "a finalizer threw after the reinitialization");

  // The replacement instance is intact, and its own handles are still freed by their finalizers.
  const fresh = mod.Numbat.new(true, true, mod.FormatType.Html);
  const result = fresh.interpret("3 m + 4 m");
  assert.equal(result.is_error, false);
  result.free();
  fresh.free();
});
