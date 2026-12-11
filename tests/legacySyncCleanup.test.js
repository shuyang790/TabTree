import test from "node:test";
import assert from "node:assert/strict";
import { createLegacySyncCleanup } from "../background/legacySyncCleanup.js";
import { removeLegacySyncSnapshot } from "../shared/treeStore.js";
import { SETTINGS_KEY, SYNC_SNAPSHOT_KEY } from "../shared/constants.js";

test("cleanup deletes only the legacy snapshot without reading or rewriting synced values", async (t) => {
  const previous = globalThis.chrome;
  const data = { [SETTINGS_KEY]: { indentPx: 24 }, [SYNC_SNAPSHOT_KEY]: { windows: [{ url: "secret" }] }, unrelated: "keep" };
  globalThis.chrome = { storage: { sync: {
    async get() { throw new Error("cleanup must not read URLs"); },
    async set() { throw new Error("cleanup must not rewrite settings"); },
    async remove(keys) { for (const key of keys) delete data[key]; }
  } } };
  t.after(() => { globalThis.chrome = previous; });
  await removeLegacySyncSnapshot();
  await removeLegacySyncSnapshot();
  assert.deepEqual(data, { [SETTINGS_KEY]: { indentPx: 24 }, unrelated: "keep" });
});

test("cleanup repeats if an old snapshot arrives during an in-flight removal", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const cleanup = createLegacySyncCleanup({ removeSnapshot: async () => {
    calls += 1;
    if (calls === 1) await pending;
  } });
  const first = cleanup.requestCleanup();
  const second = cleanup.requestCleanup();
  assert.equal(calls, 1);
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 2);
});

test("cleanup retries failures with bounded backoff and coalesces new requests", async (t) => {
  const timers = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    const timer = { callback, delay };
    timers.push(timer);
    return timer;
  });
  let failures = 4;
  let calls = 0;
  const errors = [];
  const cleanup = createLegacySyncCleanup({
    removeSnapshot: async () => { calls += 1; if (failures-- > 0) throw new Error("temporarily unavailable"); },
    onError: (error) => errors.push(error), retryBaseMs: 10, retryMaxMs: 20
  });
  await cleanup.requestCleanup();
  await cleanup.requestCleanup();
  assert.equal(calls, 1);
  const delays = [];
  while (timers.length) {
    const timer = timers.shift();
    delays.push(timer.delay);
    timer.callback();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(delays, [10, 20, 20, 20]);
  assert.equal(calls, 5);
  assert.equal(errors.length, 4);
  failures = 1;
  await cleanup.requestCleanup();
  assert.equal(timers[0].delay, 10, "a successful removal resets the retry delay");
  timers.shift().callback();
  await new Promise((resolve) => setImmediate(resolve));
});

test("default cleanup retries stay within an idle service worker's lifetime", async (t) => {
  const timers = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    const timer = { callback, delay };
    timers.push(timer);
    return timer;
  });
  let attempts = 0;
  const cleanup = createLegacySyncCleanup({ removeSnapshot: async () => {
    if (++attempts <= 8) throw new Error("temporary failure");
  } });
  await cleanup.requestCleanup();
  while (timers.length) {
    const timer = timers.shift();
    assert.ok(timer.delay > 0 && timer.delay < 30000);
    timer.callback();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(attempts, 9);
});
