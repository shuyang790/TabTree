import { expect, test } from "./extension.fixture.js";

async function injectPinnedTree(context, sidePanelPage, entries) {
  await expect(sidePanelPage.locator(".tree-row").first()).toBeVisible();
  const { windowId, settings } = await sidePanelPage.evaluate(async () => ({
    windowId: (await chrome.windows.getCurrent()).id,
    settings: (await chrome.runtime.sendMessage({ type: "GET_STATE" })).payload.settings
  }));
  const tree = {
    windowId, version: 1, rootNodeIds: [], nodes: {}, groups: {},
    selectedTabId: 1000000, updatedAt: Date.now()
  };
  entries.forEach((entry, index) => {
    const tabId = 1000000 + index;
    const nodeId = `tab:${tabId}`;
    tree.rootNodeIds.push(nodeId);
    tree.nodes[nodeId] = {
      nodeId, tabId, windowId, parentNodeId: null, childNodeIds: [],
      collapsed: false, pinned: true, groupId: null, index,
      active: index === 0, lastKnownTitle: "", lastKnownUrl: "", favIconUrl: "",
      createdAt: 1, updatedAt: 1, ...entry
    };
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const sendUpdate = () => worker.evaluate(async ({ tree, settings }) => {
    // Exercise the real renderer with deterministic favicon metadata, without
    // depending on browser-specific favicons from external sites or new tabs.
    await chrome.runtime.sendMessage({
      type: "STATE_UPDATED",
      payload: { windows: { [tree.windowId]: tree }, focusedWindowId: tree.windowId, settings }
    }).catch(() => {});
  }, { tree, settings: { ...settings, showFavicons: false } });
  await sendUpdate();
  return { tree, sendUpdate, row: (index = 0) => sidePanelPage.locator(`.tree-row[data-tab-id="${1000000 + index}"]`) };
}

test("pinned tabs keep visible fallbacks for missing and protected favicons across title and pin changes", async ({ context, sidePanelPage }, testInfo) => {
  await sidePanelPage.setViewportSize({ width: 360, height: 560 });
  const { tree, sendUpdate, row } = await injectPinnedTree(context, sidePanelPage, [
    { lastKnownTitle: "Readwise", lastKnownUrl: "https://readwise.io" },
    { lastKnownUrl: "https://example.test", favIconUrl: "chrome://favicon/https://example.test" },
    { favIconUrl: "chrome-extension://unavailable/icon.png" }
  ]);

  for (let index = 0; index < 3; index += 1) {
    await expect(row(index).locator(".favicon-fallback")).toBeVisible();
    await expect(row(index).locator(".favicon")).toBeHidden();
  }
  await expect(row().locator(".favicon-fallback")).toHaveText("R");
  await expect(row(1).locator(".favicon-fallback")).toHaveText("E");
  await expect(row(2).locator(".favicon-fallback")).toHaveClass(/favicon-fallback-generic/);
  await expect(row()).toHaveAttribute("title", "Readwise");
  await expect(row()).toHaveAttribute("aria-label", "Readwise");

  const boxes = await Promise.all([row(), row(1), row(2)].map((item) => item.boundingBox()));
  for (const box of boxes) {
    expect(box.width).toBe(32);
    expect(box.height).toBe(32);
    expect(box.y).toBe(boxes[0].y);
  }
  await sidePanelPage.screenshot({ path: testInfo.outputPath("pinned-fallbacks.png") });

  tree.nodes["tab:1000000"].lastKnownTitle = "Archive";
  await sendUpdate();
  await expect(row().locator(".favicon-fallback")).toHaveText("A");
  await expect(row()).toHaveAttribute("title", "Archive");
  await expect(row()).toHaveAttribute("aria-label", "Archive");

  tree.nodes["tab:1000000"].pinned = false;
  await sendUpdate();
  await expect(row()).not.toHaveClass(/pinned-row/);
  await expect(row().locator(".favicon-fallback")).toBeHidden();
  await expect(row().locator(".title")).toBeVisible();

  tree.nodes["tab:1000000"].pinned = true;
  await sendUpdate();
  await expect(row()).toHaveClass(/pinned-row/);
  await expect(row().locator(".favicon-fallback")).toBeVisible();
  await expect(row().locator(".favicon-fallback")).toHaveText("A");
});

test("pinned favicons retain a fallback while loading or broken and recover on a new URL", async ({ context, sidePanelPage }) => {
  let releaseBroken;
  let releaseValid;
  const brokenGate = new Promise((resolve) => { releaseBroken = resolve; });
  const validGate = new Promise((resolve) => { releaseValid = resolve; });
  const requests = { broken: 0, valid: 0 };
  await context.route("https://tabtree-test.invalid/favicon/*", async (route) => {
    if (route.request().url().endsWith("broken.png")) {
      requests.broken += 1;
      await brokenGate;
      await route.fulfill({ status: 404, contentType: "text/plain", body: "Missing icon" });
    } else {
      requests.valid += 1;
      await validGate;
      await route.fulfill({
        status: 200, contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18"><circle cx="9" cy="9" r="8" fill="blue"/></svg>'
      });
    }
  });

  try {
    const { tree, sendUpdate, row } = await injectPinnedTree(context, sidePanelPage, [{
      lastKnownTitle: "GitHub", lastKnownUrl: "https://github.com",
      favIconUrl: "https://tabtree-test.invalid/favicon/broken.png"
    }]);
    const image = row().locator(".favicon");
    const fallback = row().locator(".favicon-fallback");
    await expect.poll(() => requests.broken).toBe(1);
    await expect(fallback).toBeVisible();
    await expect(fallback).toHaveText("G");
    await expect(image).toBeHidden();

    releaseBroken();
    await expect.poll(() => image.evaluate((img) => img.complete && img.naturalWidth === 0)).toBe(true);
    await expect(fallback).toBeVisible();
    await expect(image).toBeHidden();

    tree.nodes["tab:1000000"].lastKnownTitle = "Repository";
    await sendUpdate();
    await expect(fallback).toHaveText("R");
    await sidePanelPage.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(requests.broken).toBe(1);

    tree.nodes["tab:1000000"].favIconUrl = "https://tabtree-test.invalid/favicon/valid.svg";
    await sendUpdate();
    await expect.poll(() => requests.valid).toBe(1);
    await expect(fallback).toBeVisible();
    await expect(image).toBeHidden();

    releaseValid();
    await expect.poll(() => image.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);
    await expect(image).toBeVisible();
    await expect(fallback).toBeHidden();
    const iconBox = await image.boundingBox();
    const rowBox = await row().boundingBox();
    expect(iconBox.width).toBe(18);
    expect(iconBox.height).toBe(18);
    expect(iconBox.x + iconBox.width / 2).toBeCloseTo(rowBox.x + rowBox.width / 2, 1);
    expect(iconBox.y + iconBox.height / 2).toBeCloseTo(rowBox.y + rowBox.height / 2, 1);

    tree.nodes["tab:1000000"].favIconUrl = "";
    await sendUpdate();
    await expect(fallback).toBeVisible();
    await expect(fallback).toHaveText("R");
    await expect(image).toBeHidden();
  } finally {
    releaseBroken();
    releaseValid();
    await context.unrouteAll({ behavior: "wait" });
  }
});
