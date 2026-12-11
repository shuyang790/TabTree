// Cleanup is independent of local persistence: a Sync failure must not prevent
// tabs from opening or their local tree from being saved and restored.
export function createLegacySyncCleanup({
  removeSnapshot,
  onError = () => {},
  retryBaseMs = 1000,
  // Stay below MV3's idle timeout so failed removals retry before suspension.
  retryMaxMs = 20000
}) {
  let pending = false;
  let inFlight = null;
  let retryTimer = null;
  let retryDelayMs = retryBaseMs;

  function flush() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      while (pending) {
        pending = false;
        try {
          await removeSnapshot();
          retryDelayMs = retryBaseMs;
        } catch (error) {
          pending = true;
          onError(error);
          retryTimer = setTimeout(() => {
            retryTimer = null;
            void flush();
          }, retryDelayMs);
          retryDelayMs = Math.min(retryDelayMs * 2, retryMaxMs);
          break;
        }
      }
    })().finally(() => {
      inFlight = null;
      // A new sync change can arrive while the previous attempt is finishing.
      if (pending && !retryTimer) void flush();
    });
    return inFlight;
  }

  return {
    requestCleanup() {
      pending = true;
      return retryTimer ? Promise.resolve() : flush();
    }
  };
}
