import { expect, test } from "./extension.fixture.js";

test("tree edits stay local and recover after a worker restart without Sync metadata", async ({ context, sidePanelPage, extensionId }) => {
  await expect(sidePanelPage.locator(".tree-row").first()).toBeVisible();
  const setup = await sidePanelPage.evaluate(async () => {
    globalThis.__testSyncTreeWrites = [];
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "sync") return;
      for (const [key, change] of Object.entries(changes)) {
        // Observe writes, not just the final store: immediate cleanup must not
        // conceal a transient upload of browsing data during ordinary edits.
        if (key !== "settings.v1" && change.newValue !== undefined) {
          globalThis.__testSyncTreeWrites.push({ key, value: change.newValue });
        }
      }
    });

    const patch = await chrome.runtime.sendMessage({
      type: "PATCH_SETTINGS", payload: { settingsPatch: { indentPx: 25 } }
    });
    if (!patch?.ok) throw new Error("Unable to save preferences for the Sync test");
    const settings = (await chrome.storage.sync.get("settings.v1"))["settings.v1"];
    const windowId = (await chrome.windows.getCurrent()).id;
    const parent = await chrome.tabs.create({
      windowId, url: "data:text/html,<title>Local-only parent privacy marker</title>"
    });
    const child = await chrome.tabs.create({
      windowId, url: "data:text/html,<title>Local-only child privacy marker</title>"
    });
    const groupId = await chrome.tabs.group({ tabIds: [parent.id, child.id] });
    await chrome.tabGroups.update(groupId, { title: "Local-only group privacy marker", color: "blue" });
    for (const payload of [
      { type: "REPARENT_TAB", tabId: child.id, newParentTabId: parent.id },
      { type: "TOGGLE_COLLAPSE", tabId: parent.id }
    ]) {
      const response = await chrome.runtime.sendMessage({ type: "TREE_ACTION", payload });
      if (!response?.ok) throw new Error(`Unable to apply ${payload.type} in the Sync test`);
    }
    return {
      windowId, parentId: parent.id, childId: child.id, groupId,
      parentUrl: parent.url || parent.pendingUrl,
      childUrl: child.url || child.pendingUrl,
      settings
    };
  });

  await expect.poll(() => sidePanelPage.evaluate(async ({ windowId, parentId, childId, groupId }) => {
    const key = `tree.local.v1.${windowId}`;
    const tree = (await chrome.storage.local.get(key))[key];
    return {
      parent: tree?.nodes?.[`tab:${childId}`]?.parentNodeId,
      collapsed: tree?.nodes?.[`tab:${parentId}`]?.collapsed,
      groupTitle: tree?.groups?.[groupId]?.title
    };
  }, setup)).toEqual({
    parent: `tab:${setup.parentId}`,
    collapsed: true,
    groupTitle: "Local-only group privacy marker"
  });

  // The removed uploader was throttled by two seconds. Observe beyond that
  // interval so a delayed upload cannot pass merely because local writes won.
  const persisted = await sidePanelPage.evaluate(async () => {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return {
      sync: await chrome.storage.sync.get(null),
      treeWrites: globalThis.__testSyncTreeWrites
    };
  });
  expect(persisted.sync).toEqual({ "settings.v1": setup.settings });
  expect(persisted.treeWrites).toEqual([]);

  const cdp = await context.newCDPSession(sidePanelPage);
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const workerTarget = targetInfos.find((target) => target.type === "service_worker"
      && target.url.startsWith(`chrome-extension://${extensionId}/`));
    expect(workerTarget).toBeTruthy();
    await cdp.send("Target.closeTarget", { targetId: workerTarget.targetId });
  } finally {
    await cdp.detach();
  }

  // Simulate an old device reintroducing its snapshot while this worker is
  // stopped. The next worker must remove it and retain the local relationship.
  await sidePanelPage.evaluate(async ({ windowId, parentUrl, childUrl }) => {
    await chrome.storage.sync.set({
      "tree.sync.snapshot.v1": {
        v: 1, t: Date.now(), windows: [{
          w: String(windowId),
          n: [{ u: childUrl, p: "", c: 0 }, { u: parentUrl, p: childUrl, c: 0 }]
        }]
      }
    });
  }, setup);

  await expect.poll(() => sidePanelPage.evaluate(async ({ windowId, parentId, childId }) => {
    const response = await chrome.runtime.sendMessage({ type: "GET_STATE", payload: { windowId } });
    const tree = response?.payload?.windows?.[windowId];
    return {
      parent: tree?.nodes?.[`tab:${childId}`]?.parentNodeId,
      parentIsRoot: tree?.nodes?.[`tab:${parentId}`]?.parentNodeId === null,
      collapsed: tree?.nodes?.[`tab:${parentId}`]?.collapsed,
      sync: await chrome.storage.sync.get(null)
    };
  }, setup), { timeout: 15000 }).toEqual({
    parent: `tab:${setup.parentId}`,
    parentIsRoot: true,
    collapsed: true,
    sync: { "settings.v1": setup.settings }
  });
});
