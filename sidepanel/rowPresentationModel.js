export function normalizedDepth(depth, options = {}) {
  const { maxVisualDepth = 8 } = options;
  const value = Number.isFinite(depth) ? Math.trunc(depth) : 1;
  return Math.max(1, Math.min(maxVisualDepth, value));
}

export function safeFaviconUrl(node, options = {}) {
  const { showFavicons = true } = options;
  const shouldShow = !!node?.pinned || !!showFavicons;
  const rawUrl = shouldShow ? node?.favIconUrl || "" : "";
  return rawUrl && !rawUrl.startsWith("chrome://") && !rawUrl.startsWith("chrome-extension://")
    ? rawUrl
    : "";
}

export function faviconFallbackText(node) {
  const initial = (value) => String(value || "").normalize("NFC").match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() || "";
  // Notification counters should not turn a site's fallback into a changing number.
  const title = String(node?.lastKnownTitle || "").replace(/^[^\p{L}\p{N}]*\(\d+\)\s*/u, "");
  const titleInitial = initial(title);
  if (titleInitial) {
    return titleInitial;
  }
  try {
    const url = new URL(node?.lastKnownUrl);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return initial(url.hostname.replace(/^www\./i, ""));
    }
  } catch {
    // Tabs without a useful title or hostname use the generic page icon.
  }
  return "";
}

