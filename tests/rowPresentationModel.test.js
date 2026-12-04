import test from "node:test";
import assert from "node:assert/strict";
import {
  faviconFallbackText,
  normalizedDepth,
  safeFaviconUrl
} from "../sidepanel/rowPresentationModel.js";

test("normalizedDepth clamps depth to visual bounds", () => {
  assert.equal(normalizedDepth(3, { maxVisualDepth: 8 }), 3);
  assert.equal(normalizedDepth(0, { maxVisualDepth: 8 }), 1);
  assert.equal(normalizedDepth(99, { maxVisualDepth: 8 }), 8);
  assert.equal(normalizedDepth(NaN, { maxVisualDepth: 8 }), 1);
});

test("faviconFallbackText makes missing favicons recognizable from tab titles", () => {
  assert.equal(faviconFallbackText({ lastKnownTitle: "Readwise" }), "R");
  assert.equal(faviconFallbackText({ lastKnownTitle: "  🔖 (2) Inbox" }), "I");
  assert.equal(faviconFallbackText({ lastKnownTitle: "(42) Inbox" }), "I");
  assert.equal(faviconFallbackText({ lastKnownTitle: "2026 calendar" }), "2");
  assert.equal(faviconFallbackText({ lastKnownTitle: "🗒️ e\u0301tudes" }), "É");
  assert.equal(faviconFallbackText({ lastKnownTitle: "日本語のページ" }), "日");
});

test("faviconFallbackText uses the site hostname when no useful title is available", () => {
  assert.equal(faviconFallbackText({ lastKnownTitle: "", lastKnownUrl: "https://www.example.test/path" }), "E");
  assert.equal(faviconFallbackText({ lastKnownTitle: "🔖", lastKnownUrl: "http://docs.example.test/path" }), "D");
  assert.equal(faviconFallbackText({ lastKnownTitle: "Title first", lastKnownUrl: "https://example.test" }), "T");
});

test("faviconFallbackText leaves unidentified and internal pages to the generic icon", () => {
  for (const lastKnownUrl of ["", "not a URL", "chrome://newtab", "chrome-extension://extension/page.html", "about:blank", "file:///tmp/notes.html"]) {
    assert.equal(faviconFallbackText({ lastKnownTitle: "", lastKnownUrl }), "");
  }
  assert.equal(faviconFallbackText(), "");
});

test("safeFaviconUrl hides favicons based on settings and protected schemes", () => {
  const httpNode = { pinned: false, favIconUrl: "https://example.com/icon.png" };
  const chromeNode = { pinned: false, favIconUrl: "chrome://favicon/https://example.com" };
  const extensionNode = { pinned: false, favIconUrl: "chrome-extension://abc/icon.png" };
  const pinnedNode = { pinned: true, favIconUrl: "https://example.com/pinned.png" };

  assert.equal(safeFaviconUrl(httpNode, { showFavicons: true }), "https://example.com/icon.png");
  assert.equal(safeFaviconUrl(httpNode, { showFavicons: false }), "");
  assert.equal(safeFaviconUrl(chromeNode, { showFavicons: true }), "");
  assert.equal(safeFaviconUrl(extensionNode, { showFavicons: true }), "");
  assert.equal(safeFaviconUrl(pinnedNode, { showFavicons: false }), "https://example.com/pinned.png");
});

