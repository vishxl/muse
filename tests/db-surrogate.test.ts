import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createStore, wellFormed } from "../apps/server/src/db.ts";

/**
 * Regression: a model-written computer command containing a lone surrogate
 * (for example a Python source line with "\ud83d" escaped mid-pair) made the
 * receipt write fail with "unsupported Unicode escape sequence" (Postgres) /
 * "invalid input syntax for type json" (PGlite), killing the tool call. The
 * store now sanitizes every write payload.
 */
test("writes tolerate lone surrogates instead of failing the insert", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "openmuse-surrogate-"));
  const db = await createStore({ dataDir: directory });
  try {
    const command = 'python3 -c "print("\\ud83d emoji")"';
    await db.put("owner", "test", { id: "t1", command, note: "trailing \ud800" });
    const saved = (await db.get<{ command: string; note: string }>("owner", "test", "t1"))!;
    // The lone surrogate is replaced with U+FFFD; the rest of the command is intact.
    assert.match(saved.command, /python3 -c/);
    assert.doesNotMatch(saved.command, /[\ud800-\udfff]/);
    // compareAndSwap payloads are sanitized too.
    const patched = await db.compareAndSwap<{ note: string }>(
      "owner",
      "test",
      "t1",
      { note: "trailing \ud800" },
      { note: "patch \udfff" },
    );
    assert.ok(patched);
    assert.doesNotMatch(patched.note, /[\ud800-\udfff]/);
    // insertIfAbsent path.
    await db.insertIfAbsent("owner", "test", { id: "t2", text: "lead \ud83d tail" });
    const second = (await db.get<{ text: string }>("owner", "test", "t2"))!;
    assert.match(second.text, /lead � tail/);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("wellFormed leaves clean data untouched and handles nested shapes", () => {
  const value = { a: "ok", b: [1, "two", { c: true, d: null }], e: undefined };
  assert.deepEqual(wellFormed(value), {
    a: "ok",
    b: [1, "two", { c: true, d: null }],
    e: undefined,
  });
  assert.equal(wellFormed("plain"), "plain");
  assert.equal(wellFormed(42), 42);
});
