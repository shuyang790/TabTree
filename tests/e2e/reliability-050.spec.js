import { expect, test } from "./extension.fixture.js";

test("a rejected close keeps the tab visible, reports the failure, and allows a successful retry", async ({ context, sidePanelPage }) => {
  const target = await context.newPage();
  await target.goto("data:text/html,<title>Close failure retry target</title>");
  const row = sidePanelPage.locator(".tree-row").filter({
    has: sidePanelPage.locator(".title", { hasText: "Close failure retry target" })
  });
  await expect(row).toBeVisible();
  await row.click();
  const tabId = Number(await row.getAttribute("data-tab-id"));
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const pageErrors = [];
  sidePanelPage.on("pageerror", (error) => pageErrors.push(error.message));

  await worker.evaluate((blockedTabId) => {
    globalThis.__testOriginalTabsRemove = chrome.tabs.remove;
    chrome.tabs.remove = async (ids) => {
      if ((Array.isArray(ids) ? ids : [ids]).includes(blockedTabId)) {
        throw new Error("Test rejection while closing a live tab");
      }
      return globalThis.__testOriginalTabsRemove(ids);
    };
  }, tabId);

  try {
    await row.locator('[data-action="close-tab"]').click();
    const errorStatus = sidePanelPage.locator("#close-error");
    const expectedMessage = await sidePanelPage.evaluate(() => chrome.i18n.getMessage("closeTabsFailed"));
    await expect(errorStatus).toBeVisible();
    await expect(errorStatus).toHaveText(expectedMessage);
    await expect(errorStatus).toHaveAttribute("role", "status");
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("aria-selected", "true");
    expect(await sidePanelPage.evaluate(async (id) => {
      const tab = await chrome.tabs.get(id);
      const response = await chrome.runtime.sendMessage({ type: "GET_STATE", payload: { windowId: tab.windowId } });
      return !!response.payload.windows[tab.windowId]?.nodes?.[`tab:${id}`];
    }, tabId)).toBe(true);

    await worker.evaluate(() => {
      chrome.tabs.remove = globalThis.__testOriginalTabsRemove;
      delete globalThis.__testOriginalTabsRemove;
    });
    await row.locator('[data-action="close-tab"]').click();
    await expect(row).toHaveCount(0);
    await expect(errorStatus).toBeHidden();
    expect(pageErrors).toEqual([]);
  } finally {
    await worker.evaluate(() => {
      if (globalThis.__testOriginalTabsRemove) {
        chrome.tabs.remove = globalThis.__testOriginalTabsRemove;
        delete globalThis.__testOriginalTabsRemove;
      }
    }).catch(() => {});
  }
});

test("remote settings update the worker and panel, and survive an unrelated local edit", async ({ sidePanelPage }) => {
  await expect(sidePanelPage.locator(".tree-row").first()).toBeVisible();
  await sidePanelPage.locator("#open-settings").click();

  const original = await sidePanelPage.evaluate(async () => {
    const response = await chrome.runtime.sendMessage({ type: "GET_STATE" });
    const settings = response.payload.settings;
    // A direct write generates the same storage.onChanged event as a remote
    // Chrome Sync update, without using a signed-in or real browser profile.
    await chrome.storage.sync.set({
      "settings.v1": { ...settings, indentPx: 26 },
      "tree.sync.snapshot.v1": {
        v: 1, t: Date.now(),
        windows: [{ w: "9001", n: [{ u: "https://legacy-sync-private.invalid/first", p: "", c: 0 }] }]
      }
    });
    return settings;
  });

  await expect.poll(() => sidePanelPage.evaluate(async () => {
    return (await chrome.runtime.sendMessage({ type: "GET_STATE" })).payload.settings.indentPx;
  })).toBe(26);
  await expect(sidePanelPage.locator('input[name="indentPx"]')).toHaveValue("26");
  await expect.poll(() => sidePanelPage.evaluate(async () => {
    return (await chrome.storage.sync.get("tree.sync.snapshot.v1"))["tree.sync.snapshot.v1"] ?? null;
  })).toBeNull();

  const nextShowCloseButton = !original.showCloseButton;
  await sidePanelPage.locator('input[name="showCloseButton"]').setChecked(nextShowCloseButton);
  await expect.poll(() => sidePanelPage.evaluate(async () => {
    const settings = (await chrome.storage.sync.get("settings.v1"))["settings.v1"];
    return { indentPx: settings.indentPx, showCloseButton: settings.showCloseButton };
  })).toEqual({ indentPx: 26, showCloseButton: nextShowCloseButton });

  // Also cover a local patch sent immediately after the external write, before
  // the panel has rendered the new settings notification.
  const immediateResult = await sidePanelPage.evaluate(async () => {
    const settings = (await chrome.storage.sync.get("settings.v1"))["settings.v1"];
    await chrome.storage.sync.set({
      "settings.v1": { ...settings, indentPx: 27 },
      "tree.sync.snapshot.v1": {
        v: 1, t: Date.now(),
        windows: [{ w: "9002", n: [{ u: "https://legacy-sync-private.invalid/reintroduced", p: "", c: 1 }] }]
      }
    });
    const response = await chrome.runtime.sendMessage({
      type: "PATCH_SETTINGS",
      payload: { settingsPatch: { shortcutHintsEnabled: !settings.shortcutHintsEnabled } }
    });
    const stored = (await chrome.storage.sync.get("settings.v1"))["settings.v1"];
    return {
      ok: response.ok,
      indentPx: stored.indentPx,
      shortcutHintsEnabled: stored.shortcutHintsEnabled,
      expectedShortcutHintsEnabled: !settings.shortcutHintsEnabled
    };
  });
  expect(immediateResult.ok).toBe(true);
  expect(immediateResult.indentPx).toBe(27);
  expect(immediateResult.shortcutHintsEnabled).toBe(immediateResult.expectedShortcutHintsEnabled);
  await expect(sidePanelPage.locator('input[name="indentPx"]')).toHaveValue("27");
  await expect.poll(() => sidePanelPage.evaluate(async () => {
    return Object.keys(await chrome.storage.sync.get(null)).sort();
  })).toEqual(["settings.v1"]);
});
