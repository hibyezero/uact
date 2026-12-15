// Zero-permission isolated-world cursor & takeover pill HUD overlay.
// Strictly uses Page.createIsolatedWorld + Runtime.evaluate (NO Runtime.enable, NO main-world pollution).
// All operations are fail-open so HUD errors never disrupt core browser automation.

const HUD_ROOT_ID = '__uact_hud_root';

function buildEnsureHudExpression({ mode = 'agent', label = 'UACT 运行中', x = null, y = null } = {}) {
  const payload = JSON.stringify({
    rootId: HUD_ROOT_ID,
    mode: mode === 'user_in_control' ? 'user_in_control' : 'agent',
    label: String(label || (mode === 'user_in_control' ? '人工接管中' : 'UACT 运行中')).slice(0, 80),
    x: Number.isFinite(x) ? Math.round(x) : null,
    y: Number.isFinite(y) ? Math.round(y) : null,
  });

  return `(() => {
    try {
      const cfg = ${payload};
      const doc = document;
      const mountTarget = doc.documentElement || doc.body;
      if (!mountTarget) return { ok: false, mounted: false };

      let st = globalThis.__uactHudState;
      const existingHost = doc.getElementById(cfg.rootId);
      if (!st || !st.host || !st.host.isConnected || st.host !== existingHost) {
        if (existingHost && existingHost.parentNode) {
          try { existingHost.parentNode.removeChild(existingHost); } catch {}
        }
        const host = doc.createElement('div');
        host.id = cfg.rootId;
        host.setAttribute('data-uact-hud', '1');
        host.setAttribute('aria-hidden', 'true');
        host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;margin:0;padding:0;border:0;background:transparent;';
        const shadow = host.attachShadow({ mode: 'closed' });

        const style = doc.createElement('style');
        style.textContent = \`
          :host { all: initial; }
          #dot {
            position: fixed;
            left: -40px;
            top: -40px;
            width: 14px;
            height: 14px;
            border-radius: 50%;
            pointer-events: none;
            transform: translate(-50%, -50%);
            transition: left 60ms linear, top 60ms linear, background-color 120ms ease, box-shadow 120ms ease;
            border: 2px solid #ffffff;
            box-sizing: border-box;
            background: #0969da;
            box-shadow: 0 0 0 3px rgba(9, 105, 218, 0.28), 0 2px 6px rgba(0, 0, 0, 0.28);
          }
          #dot.user {
            background: #d97706;
            box-shadow: 0 0 0 4px rgba(217, 119, 6, 0.32), 0 2px 6px rgba(0, 0, 0, 0.28);
          }
          #pill {
            position: fixed;
            right: 14px;
            bottom: 14px;
            pointer-events: auto;
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 10px;
            border-radius: 999px;
            font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
            color: #ffffff;
            background: rgba(15, 23, 42, 0.88);
            border: 1px solid rgba(56, 189, 248, 0.55);
            box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28);
            user-select: none;
          }
          #pill.user {
            background: rgba(120, 53, 15, 0.94);
            border-color: rgba(251, 191, 36, 0.85);
          }
          #badge {
            width: 8px;
            height: 8px;
            border-radius: 50%;
            background: #38bdf8;
            flex: 0 0 auto;
          }
          #pill.user #badge {
            background: #fbbf24;
          }
          #label {
            max-width: 220px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
          }
          #btn {
            appearance: none;
            border: 0;
            border-radius: 999px;
            padding: 3px 9px;
            font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
            cursor: pointer;
            color: #0f172a;
            background: #e2e8f0;
          }
          #pill.user #btn {
            background: #fef3c7;
            color: #78350f;
          }
          #btn:hover { opacity: 0.92; }
        \`;

        const dot = doc.createElement('div');
        dot.id = 'dot';

        const pill = doc.createElement('div');
        pill.id = 'pill';
        const badge = doc.createElement('span');
        badge.id = 'badge';
        const labelEl = doc.createElement('span');
        labelEl.id = 'label';
        const btn = doc.createElement('button');
        btn.id = 'btn';
        btn.type = 'button';

        pill.appendChild(badge);
        pill.appendChild(labelEl);
        pill.appendChild(btn);

        shadow.appendChild(style);
        shadow.appendChild(dot);
        shadow.appendChild(pill);
        mountTarget.appendChild(host);

        st = {
          host,
          dot,
          pill,
          labelEl,
          btn,
          mode: 'agent',
          applyMode(nextMode, nextLabel) {
            st.mode = nextMode === 'user_in_control' ? 'user_in_control' : 'agent';
            const isUser = st.mode === 'user_in_control';
            st.dot.className = isUser ? 'user' : '';
            st.pill.className = isUser ? 'user' : '';
            if (typeof nextLabel === 'string' && nextLabel) {
              st.labelEl.textContent = nextLabel;
            }
            st.btn.textContent = isUser ? '▶ 继续' : '⏸ 接管';
          },
          setPillVisible(visible) {
            st.pill.style.display = visible ? 'flex' : 'none';
          },
          setVisible(visible) {
            st.host.style.display = visible ? '' : 'none';
            void st.host.offsetHeight;
          },
        };

        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          if (st.mode === 'user_in_control') {
            globalThis.__uactHudSignal = { action: 'resume', ts: Date.now() };
            st.applyMode('agent', '已交回 UACT');
          } else {
            globalThis.__uactHudSignal = { action: 'takeover', ts: Date.now() };
            st.applyMode('user_in_control', '已接管 · 完成后点继续');
          }
        });

        globalThis.__uactHudState = st;
      }

      st.applyMode(cfg.mode, cfg.label);
      if (cfg.x !== null && cfg.y !== null) {
        st.dot.style.left = cfg.x + 'px';
        st.dot.style.top = cfg.y + 'px';
      }
      return { ok: true, mounted: true, mode: st.mode };
    } catch {
      return { ok: false, mounted: false };
    }
  })()`;
}

function buildPollHudExpression({ consume = true, reattachOnMissing = false, mode = 'user_in_control', label = '人工接管中' } = {}) {
  const ensureExpr = reattachOnMissing ? buildEnsureHudExpression({ mode, label }) : 'null';
  const consumeBool = consume ? 'true' : 'false';
  const reattachBool = reattachOnMissing ? 'true' : 'false';
  return `(() => {
    try {
      const st = globalThis.__uactHudState;
      const mounted = Boolean(st && st.host && st.host.isConnected && document.getElementById(${JSON.stringify(HUD_ROOT_ID)}) === st.host);
      const sig = globalThis.__uactHudSignal && typeof globalThis.__uactHudSignal === 'object'
        ? { action: String(globalThis.__uactHudSignal.action || ''), ts: Number(globalThis.__uactHudSignal.ts || 0) }
        : null;
      if (${consumeBool} && sig) {
        globalThis.__uactHudSignal = null;
      }
      let reattached = false;
      if (!mounted && ${reattachBool} && (!sig || sig.action !== 'resume')) {
        const res = ${ensureExpr};
        reattached = Boolean(res && res.mounted);
      }
      return { ok: true, mounted: mounted || reattached, signal: sig, reattached };
    } catch {
      return { ok: false, mounted: false, signal: null, reattached: false };
    }
  })()`;
}

function isContextGoneError(err) {
  const msg = String(err?.message || err || '');
  return /cannot find context|execution context was destroyed|no frame|inspected target navigated|context with specified id/i.test(msg);
}

async function evalInIsolatedWorld(sess, expression, timeoutMs = 500) {
  if (!sess || sess.closed) return null;
  const runOnce = async () => {
    const ctxId = await sess.getIsolatedContextId(null, sess.mainFrameId, Math.max(150, timeoutMs));
    if (!ctxId) return null;
    const res = await sess.send(
      'Runtime.evaluate',
      { expression, contextId: ctxId, returnByValue: true, awaitPromise: false },
      Math.max(150, timeoutMs),
      { poisonOnTimeout: false },
    );
    return res?.result?.value ?? null;
  };

  try {
    return await runOnce();
  } catch (err) {
    if (isContextGoneError(err)) {
      sess.invalidateIsolatedContext(null, sess.mainFrameId);
      try {
        return await runOnce();
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function ensureHud(sess, { mode = 'agent', label = 'UACT 运行中', x = null, y = null, timeoutMs = 800 } = {}) {
  try {
    const val = await evalInIsolatedWorld(sess, buildEnsureHudExpression({ mode, label, x, y }), timeoutMs);
    if (val?.mounted && sess) {
      sess.hudEnabled = true;
    }
    return val || { ok: false, mounted: false };
  } catch {
    return { ok: false, mounted: false };
  }
}

export async function moveHudCursor(sess, x, y, { label = null, timeoutMs = 400 } = {}) {
  if (!sess || sess.closed || !sess.hudEnabled) return { ok: false };
  try {
    const px = Math.round(Number(x));
    const py = Math.round(Number(y));
    const labelJson = typeof label === 'string' && label ? JSON.stringify(label.slice(0, 80)) : 'null';
    const expr = `(() => {
      try {
        const st = globalThis.__uactHudState;
        if (!st || !st.host || !st.host.isConnected) return { ok: false, mounted: false };
        st.dot.style.left = ${px} + 'px';
        st.dot.style.top = ${py} + 'px';
        const nextLabel = ${labelJson};
        if (nextLabel) st.labelEl.textContent = nextLabel;
        return { ok: true, mounted: true };
      } catch { return { ok: false }; }
    })()`;
    const val = await evalInIsolatedWorld(sess, expr, timeoutMs);
    if (val && val.mounted === false) {
      // Page navigated while HUD was active: re-mount quietly
      return await ensureHud(sess, { mode: 'agent', label: label || 'UACT 运行中', x: px, y: py, timeoutMs });
    }
    return val || { ok: false };
  } catch {
    return { ok: false };
  }
}

export async function setHudPillVisible(sess, visible, { timeoutMs = 350 } = {}) {
  if (!sess || sess.closed || !sess.hudEnabled) return { ok: false };
  try {
    const expr = `(() => {
      try {
        const st = globalThis.__uactHudState;
        if (!st || !st.setPillVisible) return { ok: false };
        st.setPillVisible(${visible ? 'true' : 'false'});
        return { ok: true };
      } catch { return { ok: false }; }
    })()`;
    const val = await evalInIsolatedWorld(sess, expr, timeoutMs);
    return val || { ok: false };
  } catch {
    return { ok: false };
  }
}

export async function setHudVisible(sess, visible, { timeoutMs = 350 } = {}) {
  if (!sess || sess.closed || !sess.hudEnabled) return { ok: false };
  try {
    const expr = `(() => {
      try {
        const st = globalThis.__uactHudState;
        const host = (st && st.host) || document.getElementById(${JSON.stringify(HUD_ROOT_ID)});
        if (!host) return { ok: false };
        if (st && st.setVisible) {
          st.setVisible(${visible ? 'true' : 'false'});
        } else {
          host.style.display = ${visible ? "''" : "'none'"};
          void host.offsetHeight;
        }
        return { ok: true };
      } catch { return { ok: false }; }
    })()`;
    const val = await evalInIsolatedWorld(sess, expr, timeoutMs);
    return val || { ok: false };
  } catch {
    return { ok: false };
  }
}

export async function pollHudSignal(
  sess,
  { consume = true, reattachOnMissing = false, mode = 'user_in_control', label = '人工接管中', timeoutMs = 300 } = {},
) {
  try {
    const val = await evalInIsolatedWorld(
      sess,
      buildPollHudExpression({ consume, reattachOnMissing, mode, label }),
      timeoutMs,
    );
    if (val && typeof val === 'object') {
      if (val.mounted && sess) sess.hudEnabled = true;
      return val;
    }
    return { ok: false, mounted: false, signal: null, reattached: false };
  } catch {
    return { ok: false, mounted: false, signal: null, reattached: false };
  }
}

export async function removeHud(sess, { timeoutMs = 450 } = {}) {
  if (!sess) return { ok: false };
  sess.hudEnabled = false;
  if (sess.closed) return { ok: true };
  try {
    const expr = `(() => {
      try {
        const st = globalThis.__uactHudState;
        if (st && st.host && st.host.parentNode) st.host.parentNode.removeChild(st.host);
        const stray = document.getElementById(${JSON.stringify(HUD_ROOT_ID)});
        if (stray && stray.parentNode) stray.parentNode.removeChild(stray);
        globalThis.__uactHudState = null;
        globalThis.__uactHudSignal = null;
        return { ok: true };
      } catch { return { ok: false }; }
    })()`;
    return (await evalInIsolatedWorld(sess, expr, timeoutMs)) || { ok: false };
  } catch {
    return { ok: false };
  }
}

// Fast (<=300ms) lock-free probe used by gateway before returning 409 user_in_control.
export async function probeHudSignal(
  cdpBridge,
  extHub,
  parsedTarget,
  { consume = true, reattachOnMissing = true, mode = 'user_in_control', label = '人工接管中 · 完成后点继续', timeoutMs = 300 } = {},
) {
  const deadline = Date.now() + Math.max(80, timeoutMs);
  const rem = () => Math.max(50, deadline - Date.now());

  const existingSess = cdpBridge?.sessions?.get(parsedTarget.lockKey);
  if (existingSess && !existingSess.closed && existingSess.transport?.isOpen?.()) {
    return pollHudSignal(existingSess, { consume, reattachOnMissing, mode, label, timeoutMs: rem() });
  }

  // Fallback for /ext-cdp tabs that are attached on extHub without a CdpTargetSession
  if (parsedTarget?.kind === 'ext' && extHub) {
    const inst = extHub.instances?.get(parsedTarget.instanceId);
    const isAttached = Boolean(inst && inst.attachedTabs?.has(parsedTarget.tabId));
    if (isAttached) {
      try {
        const ft = await extHub.sendCdpCommand(parsedTarget.instanceId, parsedTarget.tabId, 'Page.getFrameTree', {}, null, Math.min(120, rem()));
        const fid = ft?.frameTree?.frame?.id;
        if (!fid || Date.now() >= deadline) return { ok: false, mounted: false, signal: null, reattached: false };
        const iso = await extHub.sendCdpCommand(
          parsedTarget.instanceId,
          parsedTarget.tabId,
          'Page.createIsolatedWorld',
          { frameId: fid, worldName: 'uact_iso' },
          null,
          Math.min(120, rem()),
        );
        const ctxId = iso?.executionContextId;
        if (!Number.isInteger(ctxId) || Date.now() >= deadline) return { ok: false, mounted: false, signal: null, reattached: false };
        const res = await extHub.sendCdpCommand(
          parsedTarget.instanceId,
          parsedTarget.tabId,
          'Runtime.evaluate',
          {
            expression: buildPollHudExpression({ consume, reattachOnMissing, mode, label }),
            contextId: ctxId,
            returnByValue: true,
            awaitPromise: false,
          },
          null,
          Math.max(60, rem()),
        );
        const val = res?.result?.value;
        if (val && typeof val === 'object') return val;
      } catch {
        return { ok: false, mounted: false, signal: null, reattached: false };
      }
    }
  }

  return { ok: false, mounted: false, signal: null, reattached: false };
}

export { HUD_ROOT_ID, buildEnsureHudExpression, buildPollHudExpression };
