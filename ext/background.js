const EXT_VERSION = '0.3.0';
const UACT_GROUP_TITLE = 'UACT';
const DEFAULT_FORBIDDEN_HOSTS = ['gemini.google.com', 'bard.google.com'];
let activeForbiddenHosts = [...DEFAULT_FORBIDDEN_HOSTS];

// Strict CDP method allowlist — blocks Runtime.enable, Network.getCookies, Storage.*, Browser.*
const ALLOWED_CDP_METHODS = new Set([
  'Page.enable',
  'Page.getFrameTree',
  'Page.getLayoutMetrics',
  'Page.navigate',
  'Page.reload',
  'Page.createIsolatedWorld',
  'Page.handleJavaScriptDialog',
  'Page.setInterceptFileChooserDialog',
  'Page.captureScreenshot',
  'DOM.enable',
  'DOM.getDocument',
  'DOM.querySelector',
  'DOM.describeNode',
  'DOM.getContentQuads',
  'DOM.getBoxModel',
  'DOM.getFrameOwner',
  'DOM.getNodeForLocation',
  'DOM.scrollIntoViewIfNeeded',
  'DOM.focus',
  'DOM.resolveNode',
  'DOM.setFileInputFiles',
  'Accessibility.enable',
  'Accessibility.getFullAXTree',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Emulation.setFocusEmulationEnabled',
  'Target.setAutoAttach',
  'Target.detachFromTarget',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Runtime.releaseObject',
]);

// Event whitelist — prevents DOM mutation event flood over IPC/WS
const FORWARDED_EVENTS = new Set([
  'Page.javascriptDialogOpening',
  'Page.javascriptDialogClosed',
  'Page.frameNavigated',
  'Page.loadEventFired',
  'Page.domContentEventFired',
  'Page.fileChooserOpened',
  'DOM.documentUpdated',
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
]);

const attachedTabs = new Set();
const userCanceledTabs = new Set(); // A1+A6: Persisted to chrome.storage.session across SW restarts
const autoAcceptDialogTabs = new Set(); // Opt-in tabs (e.g. automation clients) that auto-accept JS/beforeunload dialogs
const userAddedTabs = new Set(); // Tabs manually added to UACT group by user toolbar click
let loadStatePromise = null;
let ws = null;
let connecting = false; // A5: Prevents concurrent connectToGateway() races
let authenticated = false;
let reconnectTimer = null;
let heartbeatTimer = null;
let backoffMs = 1000;
let authFailCount = 0;
let cachedInstanceId = null;

function detectBrowserLabel() {
  const ua = typeof navigator !== 'undefined' && navigator.userAgent ? navigator.userAgent : '';
  const edg = /Edg\/(\d+)/.exec(ua);
  if (edg) return `Edge/${edg[1]}`;
  const opr = /OPR\/(\d+)/.exec(ua);
  if (opr) return `Opera/${opr[1]}`;
  const chr = /Chrome\/(\d+)/.exec(ua);
  if (chr) return `Chrome/${chr[1]}`;
  return 'Chromium';
}

function loadSessionSets() {
  if (!loadStatePromise) {
    loadStatePromise = (async () => {
      try {
        const s = await chrome.storage.session.get([
          'uactAttachedTabs',
          'uactUserCanceledTabs',
          'uactAutoAcceptDialogTabs',
          'uactUserAddedTabs',
        ]);
        if (Array.isArray(s?.uactAttachedTabs)) {
          for (const id of s.uactAttachedTabs) {
            if (Number.isInteger(id)) attachedTabs.add(id);
          }
        }
        if (Array.isArray(s?.uactUserCanceledTabs)) {
          for (const id of s.uactUserCanceledTabs) {
            if (Number.isInteger(id)) userCanceledTabs.add(id);
          }
        }
        if (Array.isArray(s?.uactAutoAcceptDialogTabs)) {
          for (const id of s.uactAutoAcceptDialogTabs) {
            if (Number.isInteger(id)) autoAcceptDialogTabs.add(id);
          }
        }
        if (Array.isArray(s?.uactUserAddedTabs)) {
          for (const id of s.uactUserAddedTabs) {
            if (Number.isInteger(id)) userAddedTabs.add(id);
          }
        }
      } catch {}
    })();
  }
  return loadStatePromise;
}

function persistSessionSets() {
  chrome.storage.session
    .set({
      uactAttachedTabs: [...attachedTabs],
      uactUserCanceledTabs: [...userCanceledTabs],
      uactAutoAcceptDialogTabs: [...autoAcceptDialogTabs],
      uactUserAddedTabs: [...userAddedTabs],
    })
    .catch(() => {});
}

function isForbiddenUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  let candidate = urlStr.trim();
  if (/^(blob|filesystem):/i.test(candidate)) {
    candidate = candidate.replace(/^(blob|filesystem):/i, '');
  }
  let u;
  try {
    u = new URL(candidate);
  } catch {
    return false;
  }
  const host = u.hostname.replace(/\.+$/, '').toLowerCase();
  return activeForbiddenHosts.some((d) => host === d || host.endsWith('.' + d));
}

function isRestrictedBrowserUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  return /^(chrome|edge|chrome-extension|devtools|view-source):/i.test(urlStr) ||
    /^https:\/\/chromewebstore\.google\.com\b/i.test(urlStr) ||
    /^https:\/\/chrome\.google\.com\/webstore\b/i.test(urlStr);
}

async function getInstanceId() {
  if (cachedInstanceId) return cachedInstanceId;
  const stored = await chrome.storage.local.get('uactInstanceId');
  if (stored && typeof stored.uactInstanceId === 'string' && stored.uactInstanceId.length >= 8) {
    cachedInstanceId = stored.uactInstanceId;
    return cachedInstanceId;
  }
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  cachedInstanceId = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  await chrome.storage.local.set({ uactInstanceId: cachedInstanceId });
  return cachedInstanceId;
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function loadLocalConfig() {
  try {
    const url = chrome.runtime.getURL('config.local.json');
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return null;
    const cfg = await res.json();
    if (!cfg || !Number.isInteger(cfg.port) || typeof cfg.extToken !== 'string' || !cfg.extToken) {
      return null;
    }
    // A7: Merge additional forbidden hosts published by uactd with built-in defaults
    const merged = new Set(DEFAULT_FORBIDDEN_HOSTS);
    if (Array.isArray(cfg.forbiddenHosts)) {
      for (const h of cfg.forbiddenHosts) {
        const clean = String(h || '').trim().replace(/\.+$/, '').toLowerCase();
        if (clean) merged.add(clean);
      }
    }
    activeForbiddenHosts = [...merged];
    return cfg;
  } catch {
    return null;
  }
}

async function getUactGroupIds() {
  const groups = await chrome.tabGroups.query({ title: UACT_GROUP_TITLE });
  return new Set(groups.map((g) => g.id));
}

async function isTabInUactGroup(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, code: 'target_not_found', status: 404, message: `Tab ${tabId} does not exist` };
  }
  if (isForbiddenUrl(tab.url) || isForbiddenUrl(tab.pendingUrl)) {
    return { ok: false, code: 'url_forbidden', status: 403, message: `Tab ${tabId} points to a forbidden domain` };
  }
  if (isRestrictedBrowserUrl(tab.url) || isRestrictedBrowserUrl(tab.pendingUrl)) {
    return { ok: false, code: 'restricted_page', status: 403, message: `Tab ${tabId} is a restricted browser page` };
  }
  if (tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
    return { ok: false, code: 'tab_not_authorized', status: 403, message: `Tab ${tabId} is not inside the "${UACT_GROUP_TITLE}" TabGroup. Click the UACT toolbar icon on that tab to authorize it.` };
  }
  const allowedGroups = await getUactGroupIds();
  if (!allowedGroups.has(tab.groupId)) {
    return { ok: false, code: 'tab_not_authorized', status: 403, message: `Tab ${tabId} is in another TabGroup, not "${UACT_GROUP_TITLE}"` };
  }
  return { ok: true, tab };
}

// A4: Track ONLY this extension's own attached tabs via storage.session (never confuse user DevTools!)
async function syncAttachedTargets() {
  await loadSessionSets();
  try {
    const liveIds = new Set((await chrome.tabs.query({})).map((t) => t.id).filter(Number.isInteger));
    let changed = false;
    for (const id of [...attachedTabs]) {
      if (!liveIds.has(id)) {
        attachedTabs.delete(id);
        changed = true;
      }
    }
    for (const id of [...autoAcceptDialogTabs]) {
      if (!liveIds.has(id)) {
        autoAcceptDialogTabs.delete(id);
        changed = true;
      }
    }
    for (const id of [...userAddedTabs]) {
      if (!liveIds.has(id)) {
        userAddedTabs.delete(id);
        changed = true;
      }
    }
    if (changed) persistSessionSets();
  } catch {}
}

async function detachQuietly(tabId) {
  attachedTabs.delete(tabId);
  persistSessionSets();
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

function sendWsJson(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch {}
}

// Top-level synchronous listeners (MV3 requirement)
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!Number.isInteger(source?.tabId)) return;
  if (method === 'Page.javascriptDialogOpening') {
    const handleAuto = async () => {
      await loadSessionSets();
      if (autoAcceptDialogTabs.has(source.tabId)) {
        const target = source.sessionId ? { tabId: source.tabId, sessionId: source.sessionId } : { tabId: source.tabId };
        await chrome.debugger.sendCommand(target, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
    };
    handleAuto();
  }
  if (!authenticated) return;
  if (!FORWARDED_EVENTS.has(method)) return;
  sendWsJson({
    type: 'cdp_event',
    tabId: source.tabId,
    sessionId: source.sessionId || null,
    method,
    params: params || {},
  });
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  if (!Number.isInteger(source?.tabId)) return;
  await loadSessionSets();
  attachedTabs.delete(source.tabId);
  if (reason === 'canceled_by_user') {
    userCanceledTabs.add(source.tabId);
  }
  persistSessionSets();
  if (authenticated) {
    sendWsJson({
      type: 'cdp_detach',
      tabId: source.tabId,
      reason: reason || 'detached',
    });
  }
});

// Live enforcement: detach & ungroup immediately if tab navigates to forbidden URL or leaves UACT TabGroup
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await loadSessionSets();
  const forbidden = isForbiddenUrl(changeInfo?.url) || isForbiddenUrl(tab?.url) || isForbiddenUrl(tab?.pendingUrl);
  if (forbidden) {
    if (attachedTabs.has(tabId)) {
      await detachQuietly(tabId);
      sendWsJson({ type: 'cdp_detach', tabId, reason: 'url_forbidden' });
    }
    const noneGid = chrome.tabGroups?.TAB_GROUP_ID_NONE ?? -1;
    let gid = tab?.groupId;
    if (gid === undefined) {
      try { gid = (await chrome.tabs.get(tabId))?.groupId; } catch {}
    }
    if (gid !== undefined && gid !== noneGid) {
      try {
        const allowedGroups = await getUactGroupIds();
        if (allowedGroups.has(gid)) {
          await chrome.tabs.ungroup(tabId).catch(() => {});
          userAddedTabs.delete(tabId);
          persistSessionSets();
          await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
        }
      } catch {}
    }
    return;
  }
  if (!attachedTabs.has(tabId)) return;
  if (changeInfo.groupId !== undefined) {
    const check = await isTabInUactGroup(tabId);
    if (!check.ok) {
      await detachQuietly(tabId);
      sendWsJson({ type: 'cdp_detach', tabId, reason: 'left_uact_group' });
    }
  }
});

chrome.tabGroups.onUpdated.addListener(async (group) => {
  await loadSessionSets();
  if (group.title === UACT_GROUP_TITLE) return;
  const tabs = await chrome.tabs.query({ groupId: group.id });
  for (const t of tabs) {
    if (Number.isInteger(t.id) && attachedTabs.has(t.id)) {
      await detachQuietly(t.id);
      sendWsJson({ type: 'cdp_detach', tabId: t.id, reason: 'group_renamed' });
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await loadSessionSets();
  attachedTabs.delete(tabId);
  userCanceledTabs.delete(tabId);
  autoAcceptDialogTabs.delete(tabId);
  userAddedTabs.delete(tabId);
  persistSessionSets();
});

// Toolbar icon click: toggle current tab in/out of the "UACT" TabGroup
chrome.action.onClicked.addListener(async (tab) => {
  await loadSessionSets();
  if (!tab || !Number.isInteger(tab.id)) return;
  if (isForbiddenUrl(tab.url) || isRestrictedBrowserUrl(tab.url)) return;
  const groups = await chrome.tabGroups.query({ title: UACT_GROUP_TITLE, windowId: tab.windowId });
  const existingGroup = groups[0];
  if (existingGroup && tab.groupId === existingGroup.id) {
    await detachQuietly(tab.id);
    userAddedTabs.delete(tab.id);
    persistSessionSets();
    await chrome.tabs.ungroup(tab.id);
    await chrome.action.setBadgeText({ tabId: tab.id, text: '' });
  } else {
    userCanceledTabs.delete(tab.id);
    userAddedTabs.add(tab.id);
    persistSessionSets();
    const gid = existingGroup
      ? await chrome.tabs.group({ groupId: existingGroup.id, tabIds: [tab.id] })
      : await chrome.tabs.group({ createProperties: { windowId: tab.windowId }, tabIds: [tab.id] });
    await chrome.tabGroups.update(gid, { title: UACT_GROUP_TITLE, color: 'blue' });
    await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#0969da' });
    await chrome.action.setBadgeText({ tabId: tab.id, text: 'ON' });
  }
});

async function handleRpc(id, op, payload) {
  try {
    if (op === 'ping') {
      return sendWsJson({ type: 'rpc_res', id, result: { pong: true } });
    }

    if (op === 'listTabs') {
      await syncAttachedTargets();
      const allowedGroups = await getUactGroupIds();
      const tabs = await chrome.tabs.query({});
      const visible = [];
      for (const t of tabs) {
        if (!Number.isInteger(t.id)) continue;
        if (!allowedGroups.has(t.groupId)) continue;
        if (isForbiddenUrl(t.url) || isForbiddenUrl(t.pendingUrl)) continue;
        if (isRestrictedBrowserUrl(t.url) || isRestrictedBrowserUrl(t.pendingUrl)) continue;
        visible.push({
          tabId: t.id,
          windowId: t.windowId,
          title: t.title || '',
          url: t.url || '',
          pendingUrl: t.pendingUrl || '',
          active: Boolean(t.active),
          attached: attachedTabs.has(t.id),
        });
      }
      return sendWsJson({ type: 'rpc_res', id, result: { tabs: visible } });
    }

    if (op === 'openTab') {
      await loadSessionSets();
      const url = String(payload?.url || '');
      if (!/^https?:\/\//i.test(url)) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: 'invalid_args', status: 400, message: 'openTab requires http(s) url' } });
      }
      if (isForbiddenUrl(url)) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: 'url_forbidden', status: 403, message: `Forbidden URL: ${url}` } });
      }
      const tab = await chrome.tabs.create({ url, active: Boolean(payload?.active) });
      const groups = await chrome.tabGroups.query({ title: UACT_GROUP_TITLE, windowId: tab.windowId });
      let gid;
      if (groups[0]) {
        try {
          gid = await chrome.tabs.group({ groupId: groups[0].id, tabIds: [tab.id] });
        } catch {
          gid = await chrome.tabs.group({ createProperties: { windowId: tab.windowId }, tabIds: [tab.id] });
        }
      } else {
        gid = await chrome.tabs.group({ createProperties: { windowId: tab.windowId }, tabIds: [tab.id] });
      }
      await chrome.tabGroups.update(gid, { title: UACT_GROUP_TITLE, color: 'blue' });
      await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#0969da' }).catch(() => {});
      await chrome.action.setBadgeText({ tabId: tab.id, text: 'ON' }).catch(() => {});
      if (payload?.autoAcceptDialogs === true) {
        autoAcceptDialogTabs.add(tab.id);
        persistSessionSets();
      }
      return sendWsJson({ type: 'rpc_res', id, result: { tabId: tab.id, windowId: tab.windowId, groupId: gid, url } });
    }

    if (op === 'getTab') {
      await loadSessionSets();
      const tabId = payload?.tabId;
      if (!Number.isInteger(tabId)) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: 'invalid_args', status: 400, message: 'getTab requires integer tabId' } });
      }
      if (userCanceledTabs.has(tabId)) {
        return sendWsJson({
          type: 'rpc_res',
          id,
          error: { code: 'canceled_by_user', status: 403, message: `User canceled debugging on tab ${tabId}; click UACT icon to re-authorize` },
        });
      }
      const check = await isTabInUactGroup(tabId);
      if (!check.ok) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: check.code, status: check.status, message: check.message } });
      }
      const t = check.tab;
      return sendWsJson({
        type: 'rpc_res',
        id,
        result: {
          tabId: t.id,
          windowId: t.windowId,
          url: t.url || '',
          pendingUrl: t.pendingUrl || '',
          title: t.title || '',
          active: Boolean(t.active),
          attached: attachedTabs.has(t.id),
        },
      });
    }

    if (op === 'updateTab') {
      await loadSessionSets();
      const tabId = payload?.tabId;
      if (!Number.isInteger(tabId)) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: 'invalid_args', status: 400, message: 'updateTab requires integer tabId' } });
      }
      if (typeof payload?.active !== 'boolean') {
        return sendWsJson({ type: 'rpc_res', id, error: { code: 'invalid_args', status: 400, message: 'updateTab only accepts boolean active' } });
      }
      if (userCanceledTabs.has(tabId)) {
        return sendWsJson({
          type: 'rpc_res',
          id,
          error: { code: 'canceled_by_user', status: 403, message: `User canceled debugging on tab ${tabId}; click UACT icon to re-authorize` },
        });
      }
      const check = await isTabInUactGroup(tabId);
      if (!check.ok) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: check.code, status: check.status, message: check.message } });
      }
      const updated = await chrome.tabs.update(tabId, { active: payload.active });
      return sendWsJson({
        type: 'rpc_res',
        id,
        result: { ok: true, tabId: updated?.id ?? tabId, active: Boolean(updated?.active ?? payload.active) },
      });
    }

    if (op === 'bringToFront') {
      await loadSessionSets();
      const tabId = payload?.tabId;
      if (!Number.isInteger(tabId)) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: 'invalid_args', status: 400, message: 'bringToFront requires integer tabId' } });
      }
      if (userCanceledTabs.has(tabId)) {
        return sendWsJson({
          type: 'rpc_res',
          id,
          error: { code: 'canceled_by_user', status: 403, message: `User canceled debugging on tab ${tabId}; click UACT icon to re-authorize` },
        });
      }
      const check = await isTabInUactGroup(tabId);
      if (!check.ok) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: check.code, status: check.status, message: check.message } });
      }
      await chrome.tabs.update(tabId, { active: true });
      let focused = false;
      let attentionDrawn = false;
      if (chrome.windows && Number.isInteger(check.tab.windowId)) {
        let win = null;
        try {
          win = await chrome.windows.get(check.tab.windowId);
        } catch {}
        const winOpts = {
          ...(win?.state === 'minimized' ? { state: 'normal' } : {}),
          focused: true,
          drawAttention: true,
        };
        try {
          const updatedWin = await chrome.windows.update(check.tab.windowId, winOpts);
          focused = Boolean(updatedWin?.focused);
          attentionDrawn = true;
        } catch {}
      }
      return sendWsJson({
        type: 'rpc_res',
        id,
        result: { ok: true, tabId, focused, attentionDrawn },
      });
    }

    if (op === 'attach') {
      await loadSessionSets();
      const tabId = payload?.tabId;
      if (userCanceledTabs.has(tabId)) {
        return sendWsJson({
          type: 'rpc_res',
          id,
          error: { code: 'canceled_by_user', status: 403, message: `User canceled debugging on tab ${tabId}; click UACT icon to re-authorize` },
        });
      }
      const check = await isTabInUactGroup(tabId);
      if (!check.ok) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: check.code, status: check.status, message: check.message } });
      }
      if (!attachedTabs.has(tabId)) {
        try {
          await chrome.debugger.attach({ tabId }, '1.3');
        } catch (attachErr) {
          const msg = attachErr instanceof Error ? attachErr.message : String(attachErr);
          if (!/already attached/i.test(msg)) throw attachErr;
        }
        attachedTabs.add(tabId);
        persistSessionSets();
      }
      if (autoAcceptDialogTabs.has(tabId)) {
        await chrome.debugger.sendCommand({ tabId }, 'Page.enable', {}).catch(() => {});
      }
      return sendWsJson({ type: 'rpc_res', id, result: { ok: true, tabId, url: check.tab.url || '' } });
    }

    if (op === 'detach') {
      const tabId = payload?.tabId;
      await detachQuietly(tabId);
      return sendWsJson({ type: 'rpc_res', id, result: { ok: true, tabId } });
    }

    if (op === 'closeTab') {
      await loadSessionSets();
      const tabId = payload?.tabId;
      if (!Number.isInteger(tabId)) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: 'invalid_args', status: 400, message: 'closeTab requires integer tabId' } });
      }
      if (userCanceledTabs.has(tabId)) {
        return sendWsJson({
          type: 'rpc_res',
          id,
          error: { code: 'canceled_by_user', status: 403, message: `User canceled debugging on tab ${tabId}; click UACT icon to re-authorize` },
        });
      }
      const check = await isTabInUactGroup(tabId);
      if (!check.ok) {
        return sendWsJson({ type: 'rpc_res', id, error: { code: check.code, status: check.status, message: check.message } });
      }
      const force = Boolean(payload?.force);
      const forceBeforeUnload = Boolean(payload?.forceBeforeUnload) || autoAcceptDialogTabs.has(tabId);
      if (!force && !forceBeforeUnload && userAddedTabs.has(tabId)) {
        return sendWsJson({
          type: 'rpc_res',
          id,
          error: {
            code: 'user_tab_protected',
            status: 403,
            message: `Tab ${tabId} was manually added by the user to "${UACT_GROUP_TITLE}"; pass --force to close it.`,
          },
        });
      }
      if (forceBeforeUnload) {
        // B2: Keep debugger attached + Page.enable active so onEvent auto-accepts any beforeunload dialog during remove!
        autoAcceptDialogTabs.add(tabId);
        persistSessionSets();
        if (!attachedTabs.has(tabId)) {
          try {
            await chrome.debugger.attach({ tabId }, '1.3');
            attachedTabs.add(tabId);
            persistSessionSets();
          } catch (attachErr) {
            const msg = attachErr instanceof Error ? attachErr.message : String(attachErr);
            if (/already attached/i.test(msg)) {
              attachedTabs.add(tabId);
              persistSessionSets();
            }
          }
        }
        await chrome.debugger.sendCommand({ tabId }, 'Page.enable', {}).catch(() => {});
        let removeTimer = null;
        try {
          await Promise.race([
            chrome.tabs.remove(tabId),
            new Promise((_, reject) => {
              removeTimer = setTimeout(() => reject(new Error(`closeTab(${tabId}) timed out after 5000ms`)), 5000);
            }),
          ]);
        } finally {
          if (removeTimer) clearTimeout(removeTimer);
        }
        attachedTabs.delete(tabId);
        autoAcceptDialogTabs.delete(tabId);
        userAddedTabs.delete(tabId);
        persistSessionSets();
        return sendWsJson({ type: 'rpc_res', id, result: { ok: true, tabId, forceBeforeUnload: true } });
      }
      await detachQuietly(tabId);
      userAddedTabs.delete(tabId);
      persistSessionSets();
      await chrome.tabs.remove(tabId);
      return sendWsJson({ type: 'rpc_res', id, result: { ok: true, tabId } });
    }

    if (op === 'sendCommand') {
      await loadSessionSets();
      const { tabId, sessionId, method, params } = payload || {};
      if (!ALLOWED_CDP_METHODS.has(method)) {
        return sendWsJson({
          type: 'rpc_res',
          id,
          error: { code: 'cdp_method_forbidden', status: 403, message: `CDP method "${method}" is blocked by uact-ext allowlist` },
        });
      }
      if (userCanceledTabs.has(tabId)) {
        return sendWsJson({
          type: 'rpc_res',
          id,
          error: { code: 'canceled_by_user', status: 403, message: `User canceled debugging on tab ${tabId}; click UACT icon to re-authorize` },
        });
      }
      if (method === 'Page.navigate' && isForbiddenUrl(params?.url)) {
        return sendWsJson({
          type: 'rpc_res',
          id,
          error: { code: 'url_forbidden', status: 403, message: `Blocked Page.navigate to forbidden URL: ${params?.url}` },
        });
      }
      const check = await isTabInUactGroup(tabId);
      if (!check.ok) {
        await detachQuietly(tabId);
        return sendWsJson({ type: 'rpc_res', id, error: { code: check.code, status: check.status, message: check.message } });
      }
      const target = sessionId ? { tabId, sessionId } : { tabId };
      const res = await chrome.debugger.sendCommand(target, method, params || {});
      return sendWsJson({ type: 'rpc_res', id, result: res || {} });
    }

    return sendWsJson({ type: 'rpc_res', id, error: { code: 'invalid_args', status: 400, message: `Unknown op: ${op}` } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isFileAccessDenied = /not allowed/i.test(msg) && payload?.method === 'DOM.setFileInputFiles';
    sendWsJson({
      type: 'rpc_res',
      id,
      error: {
        code: isFileAccessDenied ? 'upload_needs_file_access' : 'cdp_error',
        status: isFileAccessDenied ? 403 : 422,
        message: isFileAccessDenied
          ? 'DOM.setFileInputFiles denied by Chrome. Enable "Allow access to file URLs" for UACT Local Bridge in chrome://extensions.'
          : msg,
      },
    });
  }
}

function scheduleReconnect(delayMs) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToGateway();
  }, delayMs);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  // Application-level JSON heartbeat every 20s keeps MV3 Service Worker alive
  heartbeatTimer = setInterval(() => {
    if (authenticated && ws && ws.readyState === WebSocket.OPEN) {
      sendWsJson({ type: 'heartbeat', ts: Date.now() });
    }
  }, 20_000);
}

async function connectToGateway() {
  if (connecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  connecting = true;
  try {
    await loadSessionSets();
    const cfg = await loadLocalConfig();
    if (!cfg) {
      scheduleReconnect(Math.min(backoffMs, 5000));
      backoffMs = Math.min(backoffMs * 2, 5000);
      return;
    }

    const instanceId = await getInstanceId();
    const clientBytes = new Uint8Array(16);
    crypto.getRandomValues(clientBytes);
    const clientNonce = [...clientBytes].map((b) => b.toString(16).padStart(2, '0')).join('');

    authenticated = false;
    let socket;
    try {
      socket = new WebSocket(`ws://127.0.0.1:${cfg.port}/ext`);
    } catch {
      scheduleReconnect(Math.min(backoffMs, 5000));
      return;
    }
    ws = socket;

    socket.addEventListener('message', async (ev) => {
      if (ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }

      if (!authenticated) {
        if (msg.type === 'challenge' && typeof msg.serverNonce === 'string') {
          const clientMac = await hmacSha256Hex(cfg.extToken, `ext:${msg.serverNonce}:${instanceId}`);
          sendWsJson({
            type: 'auth',
            instanceId,
            extVersion: EXT_VERSION,
            browser: detectBrowserLabel(),
            clientNonce,
            clientMac,
          });
          return;
        }
        if (msg.type === 'auth_ok' && typeof msg.serverMac === 'string') {
          const expectedServerMac = await hmacSha256Hex(cfg.extToken, `srv:${clientNonce}:${instanceId}`);
          if (!constantTimeEqual(msg.serverMac, expectedServerMac)) {
            socket.close(4001, 'server hmac mismatch');
            return;
          }
          authenticated = true;
          backoffMs = 1000;
          authFailCount = 0;
          await syncAttachedTargets();
          startHeartbeat();
          return;
        }
        return;
      }

      if (msg.type === 'rpc_req') {
        handleRpc(msg.id, msg.op, msg.payload);
      }
    });

    socket.addEventListener('close', (ev) => {
      if (ws === socket) {
        ws = null;
        authenticated = false;
        stopHeartbeat();
        let delay;
        if (ev.code === 4001) {
          authFailCount += 1;
          delay = Math.min(300 * (2 ** Math.min(authFailCount - 1, 6)), 10_000);
        } else {
          authFailCount = 0;
          delay = backoffMs;
          backoffMs = Math.min(backoffMs * 2, 5000);
        }
        scheduleReconnect(delay);
      }
    });

    socket.addEventListener('error', () => {
      try { socket.close(); } catch {}
    });
  } finally {
    connecting = false;
  }
}

// Keepalive alarm fallback in case MV3 suspends SW while disconnected
chrome.alarms.create('uact-keepalive', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'uact-keepalive') connectToGateway();
});
chrome.runtime.onStartup.addListener(() => connectToGateway());
chrome.runtime.onInstalled.addListener(() => connectToGateway());

connectToGateway();
