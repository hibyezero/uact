import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import { WS_CLOSE } from './ws-server.mjs';
import { isForbiddenUrl } from './config.mjs';

const POST_AUTH_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB (accommodates large AX trees)

export function computeHmacHex(secret, message) {
  return crypto.createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export class ExtHub extends EventEmitter {
  constructor({ extToken, env = process.env, authTimeoutMs = 3000, rpcDefaultTimeoutMs = 10_000 } = {}) {
    super();
    this.setMaxListeners(0);
    this.extToken = extToken;
    this.env = env;
    this.authTimeoutMs = authTimeoutMs;
    this.rpcDefaultTimeoutMs = rpcDefaultTimeoutMs;
    this.instances = new Map(); // instanceId -> { conn, instanceId, extVersion, lastHeartbeatAt, reqId, pending, attachedTabs }
  }

  handleIncomingWs(conn, { markAuthed }) {
    const serverNonce = crypto.randomBytes(32).toString('hex');
    let authed = false;
    let receivedPreAuthFrame = false;

    const authTimer = setTimeout(() => {
      if (!authed) conn.close(WS_CLOSE.AUTH_FAILED, 'auth timeout');
    }, this.authTimeoutMs);
    authTimer.unref?.();

    conn.on('close', () => {
      clearTimeout(authTimer);
    });

    conn.on('message', async (raw, isBinary) => {
      if (isBinary) {
        conn.close(WS_CLOSE.PROTOCOL_ERROR, 'binary frames unsupported');
        return;
      }

      if (!authed) {
        if (receivedPreAuthFrame) {
          conn.close(WS_CLOSE.POLICY_VIOLATION, 'only one frame allowed before auth');
          return;
        }
        receivedPreAuthFrame = true;
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          conn.close(WS_CLOSE.PROTOCOL_ERROR, 'invalid auth json');
          return;
        }
        if (
          !msg ||
          msg.type !== 'auth' ||
          typeof msg.instanceId !== 'string' ||
          !/^[a-zA-Z0-9_-]{4,32}$/.test(msg.instanceId) ||
          typeof msg.clientNonce !== 'string' ||
          msg.clientNonce.length < 16 ||
          typeof msg.clientMac !== 'string'
        ) {
          conn.close(WS_CLOSE.AUTH_FAILED, 'malformed auth payload');
          return;
        }

        const expectedClientMac = computeHmacHex(this.extToken, `ext:${serverNonce}:${msg.instanceId}`);
        if (!timingSafeHexEqual(msg.clientMac, expectedClientMac)) {
          conn.close(WS_CLOSE.AUTH_FAILED, 'invalid hmac');
          return;
        }

        // Handle duplicate instanceId: probe existing live connection (1.5s); only replace if dead!
        const existing = this.instances.get(msg.instanceId);
        if (existing && !existing.conn.closed) {
          const alive = await this._probeAlive(existing, 1500);
          if (conn.closed) return; // A1: New socket died while probing old connection
          if (alive) {
            conn.close(WS_CLOSE.POLICY_VIOLATION, 'instanceId already active');
            return;
          }
          this._dropInstance(existing, 'replaced after failed probe');
        }
        if (conn.closed) return;

        clearTimeout(authTimer);
        authed = true;
        markAuthed();
        conn.setMaxMessageBytes(POST_AUTH_MAX_BYTES);

        const serverMac = computeHmacHex(this.extToken, `srv:${msg.clientNonce}:${msg.instanceId}`);
        const inst = {
          conn,
          instanceId: msg.instanceId,
          extVersion: String(msg.extVersion || 'unknown'),
          browser: typeof msg.browser === 'string' && msg.browser.trim() ? msg.browser.trim().slice(0, 48) : null,
          lastHeartbeatAt: Date.now(),
          reqId: 0,
          pending: new Map(),
          attachedTabs: new Set(),
        };
        this.instances.set(msg.instanceId, inst);

        conn.sendText(JSON.stringify({ type: 'auth_ok', serverMac }));
        conn.on('close', () => {
          if (this.instances.get(msg.instanceId) === inst) {
            this._dropInstance(inst, 'extension disconnected');
          }
        });
        this.emit('connected', msg.instanceId);
        return;
      }

      // Post-auth message dispatch
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      const inst = [...this.instances.values()].find((x) => x.conn === conn);
      if (!inst) return;
      inst.lastHeartbeatAt = Date.now();

      if (msg.type === 'heartbeat') {
        conn.sendText(JSON.stringify({ type: 'heartbeat_ack', ts: Date.now() }));
        return;
      }

      if (msg.type === 'rpc_res' && msg.id !== undefined && inst.pending.has(msg.id)) {
        const waiter = inst.pending.get(msg.id);
        inst.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || 'extension RPC error');
          err.code = msg.error.code || 'ext_rpc_error';
          err.status = msg.error.status || 422;
          waiter.reject(err);
        } else {
          waiter.resolve(msg.result);
        }
        return;
      }

      if (msg.type === 'cdp_event' && Number.isInteger(msg.tabId)) {
        this.emit('cdp_event', {
          instanceId: inst.instanceId,
          tabId: msg.tabId,
          sessionId: msg.sessionId || null,
          method: msg.method,
          params: msg.params || {},
        });
        return;
      }

      if (msg.type === 'cdp_detach' && Number.isInteger(msg.tabId)) {
        inst.attachedTabs.delete(msg.tabId);
        this.emit('cdp_detach', {
          instanceId: inst.instanceId,
          tabId: msg.tabId,
          reason: msg.reason || 'detached',
        });
      }
    });

    // Step 1: Send server challenge immediately upon upgrade
    conn.sendText(JSON.stringify({ type: 'challenge', serverNonce }));
  }

  _probeAlive(inst, timeoutMs) {
    return this.sendRpc(inst.instanceId, 'ping', {}, timeoutMs)
      .then(() => true)
      .catch(() => false);
  }

  _dropInstance(inst, reason) {
    this.instances.delete(inst.instanceId);
    const err = new Error(`Extension instance ${inst.instanceId} disconnected: ${reason}`);
    err.code = 'ext_disconnected';
    err.status = 502;
    for (const [, waiter] of inst.pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    inst.pending.clear();
    inst.attachedTabs.clear();
    try { inst.conn.close(WS_CLOSE.GOING_AWAY, reason); } catch {}
    this.emit('disconnected', inst.instanceId, reason);
  }

  sendRpc(instanceId, op, payload = {}, timeoutMs = this.rpcDefaultTimeoutMs) {
    const inst = this.instances.get(instanceId);
    if (!inst || inst.conn.closed) {
      const err = new Error(`Extension instance "${instanceId}" is not connected`);
      err.code = 'ext_not_connected';
      err.status = 503;
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const id = ++inst.reqId;
      const timer = setTimeout(() => {
        inst.pending.delete(id);
        const err = new Error(`Extension RPC ${op} timed out after ${timeoutMs}ms`);
        err.code = 'outcome_unknown';
        err.status = 504;
        err.retry = 'unsafe';
        reject(err);
      }, timeoutMs);
      inst.pending.set(id, { resolve, reject, timer });
      const sent = inst.conn.sendText(JSON.stringify({ type: 'rpc_req', id, op, payload }));
      if (!sent) {
        clearTimeout(timer);
        inst.pending.delete(id);
        const err = new Error(`Failed writing RPC ${op} to extension ${instanceId}`);
        err.code = 'ext_disconnected';
        err.status = 502;
        reject(err);
      }
    });
  }

  async listAllTabs(timeoutMs = 3000) {
    const all = [];
    for (const [instanceId, inst] of this.instances.entries()) {
      try {
        const res = await this.sendRpc(instanceId, 'listTabs', {}, timeoutMs);
        const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
        for (const t of tabs) {
          if (isForbiddenUrl(t.url, this.env).forbidden || isForbiddenUrl(t.pendingUrl, this.env).forbidden) {
            continue;
          }
          all.push({
            target: `ext:${instanceId}:${t.tabId}`,
            instanceId,
            browser: inst.browser || null,
            tabId: t.tabId,
            windowId: t.windowId,
            title: t.title || '',
            url: t.url || '',
            active: Boolean(t.active),
            attached: Boolean(t.attached),
          });
        }
      } catch {
        // Ignore single unresponsive instance when aggregating targets
      }
    }
    return all;
  }

  async listInstanceTabs(instanceId, timeoutMs = 3000) {
    if (!instanceId || typeof instanceId !== 'string') {
      const err = new Error('listInstanceTabs requires explicit instanceId');
      err.code = 'invalid_args';
      err.status = 400;
      throw err;
    }
    const inst = this.instances.get(instanceId);
    if (!inst || inst.conn.closed) {
      const err = new Error(`Extension instance "${instanceId}" is not connected`);
      err.code = 'ext_not_connected';
      err.status = 503;
      throw err;
    }
    const res = await this.sendRpc(instanceId, 'listTabs', {}, timeoutMs);
    const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
    const out = [];
    for (const t of tabs) {
      if (isForbiddenUrl(t.url, this.env).forbidden || isForbiddenUrl(t.pendingUrl, this.env).forbidden) {
        continue;
      }
      out.push({
        target: `ext:${instanceId}:${t.tabId}`,
        instanceId,
        browser: inst.browser || null,
        tabId: t.tabId,
        windowId: t.windowId,
        title: t.title || '',
        url: t.url || '',
        active: Boolean(t.active),
        attached: Boolean(t.attached),
      });
    }
    return out;
  }

  async openTab(url, { instanceId = null, requestedLabel = null, requireInstanceId = false, active = false, autoAcceptDialogs = false } = {}, timeoutMs = 5000) {
    const check = isForbiddenUrl(url, this.env);
    if (check.forbidden) {
      const err = new Error(check.message);
      err.code = 'url_forbidden';
      err.status = 403;
      err.retry = 'safe';
      throw err;
    }
    let targetInst = instanceId && String(instanceId).trim() ? String(instanceId).trim() : null;
    if (!targetInst) {
      if (requireInstanceId) {
        const err = new Error('openTab with requireInstanceId=true requires an explicit instanceId');
        err.code = 'invalid_args';
        err.status = 400;
        err.retry = 'safe';
        throw err;
      }
      const first = this.instances.keys().next();
      if (first.done) {
        const err = new Error('No connected uact-ext browser instance. Load tools/uact/ext in Chrome first.');
        err.code = 'ext_not_connected';
        err.status = 503;
        err.retry = 'safe';
        throw err;
      }
      targetInst = first.value;
    } else if (!this.instances.has(targetInst) || this.instances.get(targetInst).conn.closed) {
      const label = requestedLabel && requestedLabel !== targetInst
        ? `${requestedLabel} (instanceId=${targetInst})`
        : targetInst;
      const err = new Error(`Extension instance "${label}" is not connected (strictly refusing fallback to other instances)`);
      err.code = 'ext_not_connected';
      err.status = 503;
      err.retry = 'safe';
      throw err;
    }
    const res = await this.sendRpc(
      targetInst,
      'openTab',
      { url, active: Boolean(active), autoAcceptDialogs: Boolean(autoAcceptDialogs) },
      timeoutMs,
    );
    return {
      ok: true,
      target: `ext:${targetInst}:${res.tabId}`,
      instanceId: targetInst,
      tabId: res.tabId,
      url: res.url || url,
      groupId: res.groupId,
    };
  }

  async getTab(instanceId, tabId, timeoutMs = 3000) {
    try {
      const res = await this.sendRpc(instanceId, 'getTab', { tabId }, timeoutMs);
      if (isForbiddenUrl(res?.url, this.env).forbidden || isForbiddenUrl(res?.pendingUrl, this.env).forbidden) {
        const err = new Error(`Tab ${tabId} points to a forbidden domain`);
        err.code = 'url_forbidden';
        err.status = 403;
        throw err;
      }
      return res;
    } catch (err) {
      if (err?.code === 'invalid_args' && /Unknown op: getTab/i.test(err.message || '')) {
        const upgradeErr = new Error('Connected uact-ext instance does not support getTab yet; reload UACT Local Bridge in chrome://extensions.');
        upgradeErr.code = 'ext_upgrade_required';
        upgradeErr.status = 501;
        throw upgradeErr;
      }
      throw err;
    }
  }

  async updateTab(instanceId, tabId, { active }, timeoutMs = 3000) {
    try {
      return await this.sendRpc(instanceId, 'updateTab', { tabId, active: Boolean(active) }, timeoutMs);
    } catch (err) {
      if (err?.code === 'invalid_args' && /Unknown op: updateTab/i.test(err.message || '')) {
        const upgradeErr = new Error('Connected uact-ext instance does not support updateTab yet; reload UACT Local Bridge in chrome://extensions.');
        upgradeErr.code = 'ext_upgrade_required';
        upgradeErr.status = 501;
        throw upgradeErr;
      }
      throw err;
    }
  }

  async bringToFront(instanceId, tabId, timeoutMs = 4000) {
    try {
      return await this.sendRpc(instanceId, 'bringToFront', { tabId }, timeoutMs);
    } catch (err) {
      if (err?.code === 'invalid_args' && /Unknown op: bringToFront/i.test(err.message || '')) {
        return {
          ok: false,
          tabId,
          focused: false,
          attentionDrawn: false,
          reason: 'ext_upgrade_required',
        };
      }
      throw err;
    }
  }

  async attachTab(instanceId, tabId, timeoutMs = 5000) {
    const res = await this.sendRpc(instanceId, 'attach', { tabId }, timeoutMs);
    const inst = this.instances.get(instanceId);
    if (inst) inst.attachedTabs.add(tabId);
    return res;
  }

  async detachTab(instanceId, tabId, timeoutMs = 3000) {
    const inst = this.instances.get(instanceId);
    if (inst) inst.attachedTabs.delete(tabId);
    return this.sendRpc(instanceId, 'detach', { tabId }, timeoutMs);
  }

  async closeTab(instanceId, tabId, optsOrTimeout = 5000, maybeTimeoutMs = 5000) {
    const opts = typeof optsOrTimeout === 'object' && optsOrTimeout !== null ? optsOrTimeout : {};
    const timeoutMs = typeof optsOrTimeout === 'number' ? optsOrTimeout : maybeTimeoutMs;
    const inst = this.instances.get(instanceId);
    if (inst) inst.attachedTabs.delete(tabId);
    try {
      return await this.sendRpc(
        instanceId,
        'closeTab',
        { tabId, force: Boolean(opts.force), forceBeforeUnload: Boolean(opts.forceBeforeUnload) },
        timeoutMs,
      );
    } catch (err) {
      if (err?.code === 'invalid_args' && /Unknown op: closeTab/i.test(err.message || '')) {
        const upgradeErr = new Error('Connected uact-ext instance does not support closeTab yet; reload UACT Local Bridge in chrome://extensions.');
        upgradeErr.code = 'ext_upgrade_required';
        upgradeErr.status = 501;
        throw upgradeErr;
      }
      throw err;
    }
  }

  async sendCdpCommand(instanceId, tabId, method, params = {}, sessionId = null, timeoutMs = 5000) {
    return this.sendRpc(instanceId, 'sendCommand', { tabId, sessionId, method, params }, timeoutMs);
  }

  stats() {
    const list = [];
    for (const inst of this.instances.values()) {
      list.push({
        instanceId: inst.instanceId,
        version: inst.extVersion,
        browser: inst.browser || null,
        attachedTabs: [...inst.attachedTabs],
        lastHeartbeatAgeMs: Date.now() - inst.lastHeartbeatAt,
      });
    }
    return {
      connected: list.length > 0,
      instanceCount: list.length,
      instances: list,
    };
  }

  closeAll() {
    for (const inst of [...this.instances.values()]) {
      this._dropInstance(inst, 'gateway shutdown');
    }
  }
}
