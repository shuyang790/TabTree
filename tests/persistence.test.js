import test from "node:test";
import assert from "node:assert/strict";

import { createPersistCoordinator } from "../background/persistence.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("startup waits for recovery and migration before atomically saving dirty windows", async (t) => {
  let ready = false;
  const batches = [];
  const windows = { 1: { windowId: 1 }, 2: { windowId: 2 } };
  const coordinator = createPersistCoordinator({
    saveWindowTree: async () => assert.fail("production must batch window writes"),
    saveWindowTrees: async (state, ids) => batches.push({ state, ids }),
    getWindowsState: () => windows,
    isReady: () => ready,
    flushDebounceMs: 10000,
    heavySnapshotMinIntervalMs: 0
  });
  t.after(() => coordinator.dispose());
  coordinator.markWindowDirty(1);
  coordinator.markWindowDirty(2);
  await coordinator.flushNow();
  assert.deepEqual(batches, []);
  ready = true;
  await coordinator.flushNow();
  assert.deepEqual(batches, [{ state: windows, ids: [1, 2] }]);
});

test("capacity failure keeps the whole batch dirty until a successful local retry", async (t) => {
  let fail = true;
  let successes = 0;
  const attempts = [];
  const phases = [];
  const coordinator = createPersistCoordinator({
    saveWindowTrees: async (_state, ids) => {
      attempts.push(ids);
      if (fail) throw Object.assign(new Error("full"), { code: "LOCAL_STORAGE_CAPACITY" });
    },
    getWindowsState: () => ({ 1: { windowId: 1 }, 2: { windowId: 2 } }),
    onError: (_error, { phase }) => phases.push(phase),
    onLocalSuccess: () => successes++,
    flushDebounceMs: 10000,
    retryBaseMs: 10000,
    retryMaxMs: 10000,
    heavySnapshotMinIntervalMs: 0
  });
  t.after(() => coordinator.dispose());
  coordinator.markWindowDirty(1);
  coordinator.markWindowDirty(2);
  await coordinator.flushNow();
  assert.equal(successes, 0);
  assert.deepEqual(phases, ["window"]);
  fail = false;
  await coordinator.flushNow();
  assert.deepEqual(attempts, [[1, 2], [1, 2]]);
  assert.equal(successes, 1);
});

async function waitFor(predicate, { timeoutMs = 600, intervalMs = 10 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  assert.fail("Timed out waiting for predicate");
}

test("persist coordinator flushes dirty windows and coalesces snapshot writes", async () => {
  const windowsState = {
    1: { windowId: 1, nodes: {}, rootNodeIds: [] },
    2: { windowId: 2, nodes: {}, rootNodeIds: [] }
  };
  const windowWrites = [];
  let localSnapshotWrites = 0;
  let restoreArchiveWrites = 0;

  const coordinator = createPersistCoordinator({
    saveWindowTree: async (tree) => {
      windowWrites.push(tree.windowId);
    },
    saveLocalSnapshot: async () => {
      localSnapshotWrites += 1;
    },
    saveRestoreArchive: async () => {
      restoreArchiveWrites += 1;
    },
    getWindowsState: () => windowsState,
    flushDebounceMs: 15,
    heavySnapshotMinIntervalMs: 0
  });

  coordinator.markWindowDirty(1);
  coordinator.markWindowDirty(2);

  await waitFor(() => windowWrites.length === 2 && localSnapshotWrites >= 1 && restoreArchiveWrites >= 1);
  assert.deepEqual([...windowWrites].sort((a, b) => a - b), [1, 2]);

  coordinator.markWindowDirty(1);
  await waitFor(() => windowWrites.length === 3 && localSnapshotWrites >= 2 && restoreArchiveWrites >= 2);
  assert.equal(windowWrites.filter((id) => id === 1).length, 2);

  coordinator.dispose();
});

test("persist coordinator retries when flush fails", async () => {
  const windowsState = {
    1: { windowId: 1, nodes: {}, rootNodeIds: [] }
  };
  let windowWriteCalls = 0;
  let localSnapshotWrites = 0;
  let restoreArchiveWrites = 0;
  let errorCount = 0;
  let failFirst = true;

  const coordinator = createPersistCoordinator({
    saveWindowTree: async () => {
      windowWriteCalls += 1;
      if (failFirst) {
        failFirst = false;
        throw new Error("simulated write failure");
      }
    },
    saveLocalSnapshot: async () => {
      localSnapshotWrites += 1;
    },
    saveRestoreArchive: async () => {
      restoreArchiveWrites += 1;
    },
    getWindowsState: () => windowsState,
    onError: () => {
      errorCount += 1;
    },
    flushDebounceMs: 10,
    heavySnapshotMinIntervalMs: 0,
    retryBaseMs: 10,
    retryMaxMs: 40
  });

  coordinator.markWindowDirty(1);

  await waitFor(() => windowWriteCalls >= 2 && localSnapshotWrites >= 1 && restoreArchiveWrites >= 1 && errorCount >= 1, { timeoutMs: 1200 });
  assert.ok(windowWriteCalls >= 2);
  assert.ok(localSnapshotWrites >= 1);
  assert.ok(restoreArchiveWrites >= 1);
  assert.ok(errorCount >= 1);

  coordinator.dispose();
});

test("persist coordinator flushNow bypasses debounce and clears pending timer", async () => {
  const windowsState = {
    1: { windowId: 1, nodes: {}, rootNodeIds: [] }
  };
  let windowWrites = 0;
  let localSnapshotWrites = 0;
  let restoreArchiveWrites = 0;

  const coordinator = createPersistCoordinator({
    saveWindowTree: async () => {
      windowWrites += 1;
    },
    saveLocalSnapshot: async () => {
      localSnapshotWrites += 1;
    },
    saveRestoreArchive: async () => {
      restoreArchiveWrites += 1;
    },
    getWindowsState: () => windowsState,
    flushDebounceMs: 1000,
    heavySnapshotMinIntervalMs: 0
  });

  coordinator.markWindowDirty(1);
  await coordinator.flushNow();
  assert.equal(windowWrites, 1);
  assert.equal(localSnapshotWrites, 1);
  assert.equal(restoreArchiveWrites, 1);

  await sleep(60);
  assert.equal(windowWrites, 1);
  assert.equal(localSnapshotWrites, 1);
  assert.equal(restoreArchiveWrites, 1);

  coordinator.dispose();
});

test("persist coordinator writes local snapshot even when no windows are dirty", async () => {
  const windowsState = {
    1: { windowId: 1, nodes: {}, rootNodeIds: [] }
  };
  let windowWrites = 0;
  let localSnapshotWrites = 0;
  let restoreArchiveWrites = 0;

  const coordinator = createPersistCoordinator({
    saveWindowTree: async () => {
      windowWrites += 1;
    },
    saveLocalSnapshot: async () => {
      localSnapshotWrites += 1;
    },
    saveRestoreArchive: async () => {
      restoreArchiveWrites += 1;
    },
    getWindowsState: () => windowsState,
    flushDebounceMs: 10,
    heavySnapshotMinIntervalMs: 0
  });

  coordinator.markSnapshotDirty();
  await waitFor(() => localSnapshotWrites >= 1 && restoreArchiveWrites >= 1);
  assert.equal(windowWrites, 0);

  coordinator.dispose();
});

test("persist coordinator throttles heavy snapshots separately from window tree writes", async () => {
  const windowsState = {
    1: { windowId: 1, nodes: {}, rootNodeIds: [] }
  };
  let windowWrites = 0;
  let localSnapshotWrites = 0;
  let restoreArchiveWrites = 0;

  const coordinator = createPersistCoordinator({
    saveWindowTree: async () => {
      windowWrites += 1;
    },
    saveLocalSnapshot: async () => {
      localSnapshotWrites += 1;
    },
    saveRestoreArchive: async () => {
      restoreArchiveWrites += 1;
    },
    getWindowsState: () => windowsState,
    flushDebounceMs: 10,
    heavySnapshotMinIntervalMs: 80
  });

  coordinator.markWindowDirty(1);
  await waitFor(() => windowWrites === 1 && localSnapshotWrites === 1 && restoreArchiveWrites === 1);

  coordinator.markWindowDirty(1);
  await waitFor(() => windowWrites === 2, { timeoutMs: 600 });
  assert.equal(localSnapshotWrites, 1);
  assert.equal(restoreArchiveWrites, 1);

  await waitFor(() => localSnapshotWrites === 2 && restoreArchiveWrites === 2, { timeoutMs: 1200 });

  coordinator.dispose();
});

test("persist coordinator does not rewrite saved windows when snapshot backups fail", async () => {
  const windowsState = {
    1: { windowId: 1, nodes: {}, rootNodeIds: [] }
  };
  let windowWrites = 0;
  let localSnapshotWrites = 0;
  let errorCount = 0;

  const coordinator = createPersistCoordinator({
    saveWindowTree: async () => {
      windowWrites += 1;
    },
    saveLocalSnapshot: async () => {
      localSnapshotWrites += 1;
      throw new Error("simulated backup quota failure");
    },
    saveRestoreArchive: async () => {
      throw new Error("should not write archive after local snapshot failure");
    },
    getWindowsState: () => windowsState,
    onError: () => {
      errorCount += 1;
    },
    flushDebounceMs: 10,
    heavySnapshotMinIntervalMs: 0,
    retryBaseMs: 10,
    retryMaxMs: 10,
    snapshotRetryMaxFailures: 1,
    snapshotFailureCooldownMs: 1000
  });

  coordinator.markWindowDirty(1);
  await waitFor(() => windowWrites === 1 && localSnapshotWrites === 1 && errorCount === 1);
  await sleep(60);
  assert.equal(windowWrites, 1);

  coordinator.dispose();
});

test("backup retries respect backoff and cooldown while local window saves continue", async (t) => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  let fail = true;
  let windowWrites = 0;
  let snapshotWrites = 0;
  let archiveWrites = 0;
  let successes = 0;
  const phases = [];
  const coordinator = createPersistCoordinator({
    saveWindowTree: async () => windowWrites++,
    saveLocalSnapshot: async () => {
      snapshotWrites++;
      if (fail) throw new Error("backup quota");
    },
    saveRestoreArchive: async () => archiveWrites++,
    getWindowsState: () => ({ 1: { windowId: 1 } }),
    onError: (_error, { phase }) => phases.push(phase),
    onLocalSuccess: () => successes++,
    flushDebounceMs: 10000,
    heavySnapshotMinIntervalMs: 0,
    retryBaseMs: 10,
    retryMaxMs: 40,
    snapshotRetryMaxFailures: 2,
    snapshotFailureCooldownMs: 100
  });
  t.after(() => coordinator.dispose());
  coordinator.markWindowDirty(1);
  await coordinator.flushNow();
  assert.equal(successes, 0);
  coordinator.markWindowDirty(1);
  await coordinator.flushNow();
  assert.equal(windowWrites, 2);
  assert.equal(snapshotWrites, 1, "new window writes must not bypass backup retry backoff");
  assert.equal(successes, 1);

  now += 20;
  await coordinator.flushNow();
  assert.equal(snapshotWrites, 2);
  coordinator.markWindowDirty(1);
  await coordinator.flushNow();
  assert.equal(windowWrites, 3);
  assert.equal(snapshotWrites, 2, "backup attempts must pause during cooldown");
  assert.equal(successes, 2);

  fail = false;
  now += 100;
  await coordinator.flushNow();
  assert.equal(windowWrites, 3);
  assert.equal(snapshotWrites, 3);
  assert.equal(archiveWrites, 1);
  assert.equal(successes, 3);
  assert.deepEqual(phases, ["localSnapshot", "localSnapshot"]);
  await coordinator.flushNow();
  assert.equal(successes, 3, "an idle flush must not report a storage success");
});

for (const pendingPhase of ["snapshot", "archive"]) {
  test(`changes arriving during a local ${pendingPhase} write remain pending`, async (t) => {
    let releaseWrite;
    let notifyStarted;
    const gate = new Promise((resolve) => { releaseWrite = resolve; });
    const started = new Promise((resolve) => { notifyStarted = resolve; });
    let windows = { 1: { windowId: 1, version: 1 } };
    const windowVersions = [];
    const snapshotVersions = [];
    const archiveVersions = [];
    const coordinator = createPersistCoordinator({
      saveWindowTree: async (tree) => windowVersions.push(tree.version),
      saveLocalSnapshot: async (state) => {
        snapshotVersions.push(state[1].version);
        if (pendingPhase === "snapshot" && snapshotVersions.length === 1) {
          notifyStarted();
          await gate;
        }
      },
      saveRestoreArchive: async (state) => {
        archiveVersions.push(state[1].version);
        if (pendingPhase === "archive" && archiveVersions.length === 1) {
          notifyStarted();
          await gate;
        }
      },
      getWindowsState: () => windows,
      flushDebounceMs: 10000,
      heavySnapshotMinIntervalMs: 0
    });
    t.after(() => coordinator.dispose());
    coordinator.markWindowDirty(1);
    const firstFlush = coordinator.flushNow();
    await started;
    windows = { 1: { windowId: 1, version: 2 } };
    coordinator.markWindowDirty(1);
    releaseWrite();
    await firstFlush;
    await coordinator.flushNow();
    assert.deepEqual(windowVersions, [1, 2]);
    assert.deepEqual(snapshotVersions, [1, 2]);
    assert.deepEqual(archiveVersions, [1, 2]);
  });
}

test("changes during a canonical write retain their debounce while backups are throttled", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  let releaseWrite;
  let notifyStarted;
  const gate = new Promise((resolve) => { releaseWrite = resolve; });
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  let windows = { 1: { windowId: 1, version: 1 } };
  const windowVersions = [];
  let snapshotWrites = 0;
  const coordinator = createPersistCoordinator({
    saveWindowTree: async (tree) => {
      windowVersions.push(tree.version);
      if (tree.version === 2) {
        notifyStarted();
        await gate;
      }
    },
    saveLocalSnapshot: async () => snapshotWrites++,
    getWindowsState: () => windows,
    flushDebounceMs: 400,
    heavySnapshotMinIntervalMs: 30000
  });
  t.after(() => coordinator.dispose());
  coordinator.markWindowDirty(1);
  await coordinator.flushNow();
  assert.equal(snapshotWrites, 1);

  windows = { 1: { windowId: 1, version: 2 } };
  coordinator.markWindowDirty(1);
  const pendingFlush = coordinator.flushNow();
  await started;
  windows = { 1: { windowId: 1, version: 3 } };
  coordinator.markWindowDirty(1);
  releaseWrite();
  await pendingFlush;

  t.mock.timers.tick(399);
  assert.deepEqual(windowVersions, [1, 2]);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.deepEqual(windowVersions, [1, 2, 3]);
  assert.equal(snapshotWrites, 1, "canonical writes must not bypass backup throttling");
});

for (const pause of ["backoff", "cooldown"]) {
  test(`changes during a failed backup are saved before its ${pause} expires`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
    let releaseWrite;
    let notifyStarted;
    const gate = new Promise((resolve) => { releaseWrite = resolve; });
    const started = new Promise((resolve) => { notifyStarted = resolve; });
    let windows = { 1: { windowId: 1, version: 1 } };
    const windowVersions = [];
    let snapshotWrites = 0;
    const coordinator = createPersistCoordinator({
      saveWindowTree: async (tree) => windowVersions.push(tree.version),
      saveLocalSnapshot: async () => {
        snapshotWrites++;
        notifyStarted();
        await gate;
        throw new Error("backup quota");
      },
      getWindowsState: () => windows,
      flushDebounceMs: 400,
      heavySnapshotMinIntervalMs: 0,
      retryBaseMs: 1000,
      retryMaxMs: 4000,
      snapshotRetryMaxFailures: pause === "cooldown" ? 1 : 3,
      snapshotFailureCooldownMs: 300000
    });
    t.after(() => coordinator.dispose());
    coordinator.markWindowDirty(1);
    const pendingFlush = coordinator.flushNow();
    await started;
    windows = { 1: { windowId: 1, version: 2 } };
    coordinator.markWindowDirty(1);
    releaseWrite();
    await pendingFlush;

    t.mock.timers.tick(400);
    await new Promise(setImmediate);
    assert.deepEqual(windowVersions, [1, 2]);
    assert.equal(snapshotWrites, 1, "canonical writes must not bypass backup retry timing");
  });
}
