import { STORAGE_WRITE_DEBOUNCE_MS } from "../shared/constants.js";

export function createPersistCoordinator({
  saveWindowTree,
  saveWindowTrees = null,
  saveLocalSnapshot = async () => {},
  saveRestoreArchive = async () => {},
  getWindowsState,
  onError = () => {},
  onLocalSuccess = () => {},
  isReady = () => true,
  flushDebounceMs = STORAGE_WRITE_DEBOUNCE_MS,
  heavySnapshotMinIntervalMs = 30000,
  retryBaseMs = 500,
  retryMaxMs = 4000,
  snapshotRetryMaxFailures = 3,
  snapshotFailureCooldownMs = 5 * 60 * 1000
}) {
  const dirtyWindowIds = new Set();
  let localSnapshotDirty = false;
  let flushTimer = null;
  let flushInFlight = false;
  let windowRetryDelayMs = retryBaseMs;
  let snapshotRetryDelayMs = retryBaseMs;
  let snapshotFailureCount = 0;
  let snapshotRetryAt = 0;
  let lastLocalSnapshotAt = 0;

  function scheduleFlush(delayMs) {
    if (flushTimer) {
      clearTimeout(flushTimer);
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushPending();
    }, delayMs);
  }

  async function flushNow() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    await flushPending();
  }

  function pendingSnapshotWaitMs(now = Date.now()) {
    if (!localSnapshotDirty) {
      return null;
    }
    return Math.max(
      0,
      snapshotRetryAt - now,
      heavySnapshotMinIntervalMs - (now - lastLocalSnapshotAt)
    );
  }

  function nextPendingDelayMs() {
    if (dirtyWindowIds.size > 0) {
      return flushDebounceMs;
    }
    return pendingSnapshotWaitMs();
  }

  function scheduleSnapshotFlush(delayMs) {
    // A backup wait must not postpone canonical changes queued during a write.
    scheduleFlush(dirtyWindowIds.size > 0 ? Math.min(delayMs, flushDebounceMs) : delayMs);
  }

  function handleSnapshotFailure(error) {
    onError(error, { phase: "localSnapshot" });
    snapshotFailureCount += 1;
    if (snapshotFailureCount >= snapshotRetryMaxFailures) {
      snapshotRetryAt = Date.now() + snapshotFailureCooldownMs;
      snapshotFailureCount = 0;
      snapshotRetryDelayMs = retryBaseMs;
      scheduleSnapshotFlush(snapshotFailureCooldownMs);
      return;
    }

    snapshotRetryDelayMs = Math.min(snapshotRetryDelayMs * 2, retryMaxMs);
    snapshotRetryAt = Date.now() + snapshotRetryDelayMs;
    scheduleSnapshotFlush(snapshotRetryDelayMs);
  }

  async function flushSnapshots(windowsState, wroteWindows) {
    const now = Date.now();
    if (!localSnapshotDirty) {
      if (wroteWindows) onLocalSuccess();
      return;
    }
    const waitMs = pendingSnapshotWaitMs(now);
    if (waitMs > 0) {
      if (wroteWindows) onLocalSuccess();
      scheduleSnapshotFlush(waitMs);
      return;
    }

    // New changes arriving during either write must remain pending for the next snapshot.
    localSnapshotDirty = false;
    try {
      await saveLocalSnapshot(windowsState);
      await saveRestoreArchive(windowsState);
      lastLocalSnapshotAt = Date.now();
    } catch (error) {
      localSnapshotDirty = true;
      handleSnapshotFailure(error);
      return;
    }

    snapshotFailureCount = 0;
    snapshotRetryDelayMs = retryBaseMs;
    snapshotRetryAt = 0;
    onLocalSuccess();
  }

  async function flushPending() {
    if (!isReady()) {
      scheduleFlush(flushDebounceMs);
      return;
    }
    if (flushInFlight) {
      scheduleFlush(flushDebounceMs);
      return;
    }

    flushInFlight = true;
    let pendingWindowIds = [];
    try {
      const windowsState = getWindowsState();
      pendingWindowIds = Array.from(dirtyWindowIds);
      dirtyWindowIds.clear();

      if (saveWindowTrees && pendingWindowIds.length) {
        await saveWindowTrees(windowsState, pendingWindowIds);
      } else {
        const writeTasks = [];
        for (const windowId of pendingWindowIds) {
          const tree = windowsState[windowId];
          if (tree) writeTasks.push(saveWindowTree(tree));
        }
        if (writeTasks.length) await Promise.all(writeTasks);
      }

      windowRetryDelayMs = retryBaseMs;
      await flushSnapshots(windowsState, pendingWindowIds.length > 0);
    } catch (error) {
      for (const windowId of pendingWindowIds) {
        dirtyWindowIds.add(windowId);
      }
      onError(error, { phase: "window" });
      windowRetryDelayMs = Math.min(windowRetryDelayMs * 2, retryMaxMs);
      scheduleFlush(windowRetryDelayMs);
    } finally {
      flushInFlight = false;
      if (!flushTimer) {
        const pendingDelayMs = nextPendingDelayMs();
        if (Number.isFinite(pendingDelayMs)) {
          scheduleFlush(pendingDelayMs);
        }
      }
    }
  }

  function markWindowDirty(windowId) {
    if (Number.isInteger(windowId)) {
      dirtyWindowIds.add(windowId);
    }
    localSnapshotDirty = true;
    scheduleFlush(flushDebounceMs);
  }

  function markSnapshotDirty() {
    localSnapshotDirty = true;
    scheduleFlush(flushDebounceMs);
  }

  function forgetWindow(windowId) {
    dirtyWindowIds.delete(windowId);
    localSnapshotDirty = true;
    scheduleFlush(flushDebounceMs);
  }

  function dispose() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    dirtyWindowIds.clear();
    localSnapshotDirty = false;
  }

  return {
    dispose,
    flushNow,
    flushSoon: () => scheduleFlush(flushDebounceMs),
    forgetWindow,
    markSnapshotDirty,
    markWindowDirty
  };
}
