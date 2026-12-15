import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { TargetAxStore } from '../lib/ax-diff.mjs';
import {
  CdpBridge,
  CdpError,
  buildVisibleTextCollectorSource,
} from '../lib/cdp-bridge.mjs';
import {
  HUD_ROOT_ID,
  buildEnsureHudExpression,
  setHudVisible,
} from '../lib/hud-overlay.mjs';

function makeMockSession(lockKey, sendHandler) {
  const calls = [];
  const sess = {
    key: lockKey,
    closed: false,
    hudEnabled: false,
    activeDialog: null,
    mainFrameId: 'FRAME_MAIN',
    mainUrl: 'http://127.0.0.1/demo',
    lastX: 10,
    lastY: 10,
    lastUsedAt: Date.now(),
    childSessions: new Map(),
    frameMeta: new Map([['FRAME_MAIN', { parentFrameId: null, sessionId: null, url: 'http://127.0.0.1/demo' }]]),
    isolatedWorlds: new Map([['main|FRAME_MAIN', 77]]),
    axStore: new TargetAxStore(),
    transport: { isOpen: () => !sess.closed },
    calls,
    async getIsolatedContextId(sid, fid) {
      const key = `${sid || 'main'}|${fid || this.mainFrameId}`;
      if (!this.isolatedWorlds.has(key)) this.isolatedWorlds.set(key, 88);
      return this.isolatedWorlds.get(key);
    },
    invalidateIsolatedContext(sid, fid) {
      this.isolatedWorlds.delete(`${sid || 'main'}|${fid || this.mainFrameId}`);
    },
    releaseObjectSafe() {},
    close() {
      this.closed = true;
    },
    async send(method, params = {}, _timeout, opts = {}) {
      calls.push({ kind: 'send', method, params, opts });
      return sendHandler(method, params, opts, sess);
    },
    async sendAllowDialog(method, params = {}, _timeout, opts = {}) {
      calls.push({ kind: 'sendAllowDialog', method, params, opts });
      const res = await sendHandler(method, params, opts, sess);
      return { _result: res };
    },
  };
  return sess;
}

test('TargetAxStore: 80/20 split truncation keeps head+tail without polluting --since diff, and lookupBackendNode returns ref+role+name', () => {
  const store = new TargetAxStore();
  const buildNodes = (lastLabel = 'SUBMIT_BTN_20') => {
    const childIds = [];
    const nodes = [
      { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'LongForm' }, backendDOMNodeId: 1, childIds },
    ];
    for (let i = 1; i <= 20; i++) {
      const id = `n${i}`;
      childIds.push(id);
      nodes.push({
        nodeId: id,
        role: { value: i === 20 ? 'button' : 'StaticText' },
        name: { value: i === 20 ? lastLabel : `ITEM_${i}` },
        backendDOMNodeId: 100 + i,
        childIds: [],
      });
    }
    return nodes;
  };

  // cap = 10 -> 80/20 split: first 8 ([iframe main] + root + ITEM_1..ITEM_6) + last 2 (ITEM_19, SUBMIT_BTN_20)
  const snap1 = store.buildMultiFrameSnapshot(
    [{ sessionId: null, frameId: 'FRAME_MAIN', label: 'main', nodes: buildNodes('SUBMIT_BTN_20') }],
    { maxElements: 10, tail: false },
  );
  assert.equal(snap1.returnedElements, 10);
  assert.equal(snap1.truncated, true);
  assert.match(snap1.text, /split=80\/20/);
  assert.match(snap1.text, /ITEM_1/);
  assert.match(snap1.text, /ITEM_6/);
  assert.doesNotMatch(snap1.text, /ITEM_10/);
  assert.match(snap1.text, /12 elements omitted; showing first 8 \+ last 2 of 22/);
  assert.match(snap1.text, /ITEM_19/);
  assert.match(snap1.text, /SUBMIT_BTN_20/);

  // Consecutive --since latest with identical tree must report clean "no change" (omission banner not in entries)
  const snap2 = store.buildMultiFrameSnapshot(
    [{ sessionId: null, frameId: 'FRAME_MAIN', label: 'main', nodes: buildNodes('SUBMIT_BTN_20') }],
    { maxElements: 10, tail: false, since: 'latest' },
  );
  assert.equal(snap2.sinceStatus, 'diff');
  assert.deepEqual(snap2.diffStats, { since: snap1.snapshotId, added: 0, changed: 0, removed: 0 });
  assert.match(snap2.text, /no change/);

  // Updating tail button emits ~ diff cleanly
  const snap3 = store.buildMultiFrameSnapshot(
    [{ sessionId: null, frameId: 'FRAME_MAIN', label: 'main', nodes: buildNodes('PUBLISHING_BTN_20') }],
    { maxElements: 10, tail: false, since: 'latest' },
  );
  assert.equal(snap3.sinceStatus, 'diff');
  assert.equal(snap3.diffStats.changed, 1);
  assert.match(snap3.text, /~ .*PUBLISHING_BTN_20/);

  // Reverse lookup returns ref + role + name
  const looked = store.lookupBackendNode(120, { sessionId: null, frameId: 'FRAME_MAIN' });
  assert.ok(looked && looked.ref);
  assert.equal(looked.role, 'button');
  assert.equal(looked.name, 'PUBLISHING_BTN_20');
  assert.equal(store.lookupBackendNode(99999, { sessionId: null, frameId: 'FRAME_MAIN' }), null);

  // Invalidating frame clears lookup
  store.invalidateFrame(null, 'FRAME_MAIN');
  assert.equal(store.lookupBackendNode(120, { sessionId: null, frameId: 'FRAME_MAIN' }), null);
});

test('CdpBridge: sticky-bar hit_mismatch self-heals via center scroll; persistent modal throws hit_mismatch with blockerRef; normal click has zero extra scroll', async () => {
  const bridge = new CdpBridge({ env: {} });
  const target = { ok: true, kind: 'cdp', port: 9222, targetId: 't_heal', raw: 'cdp:9222:t_heal', lockKey: 'cdp:9222:t_heal' };
  const ctx = { remainingMs: () => 15_000 };

  // Case 1: Sticky header obscures y=20; scrollIntoView({block:'center'}) shifts element to y=360 -> heals & clicks!
  let scrolledToCenter = false;
  let scrollCalls = 0;
  const sess1 = makeMockSession(target.lockKey, async (method, params) => {
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 } };
    }
    if (method === 'DOM.getContentQuads' && params.backendNodeId === 500) {
      const y = scrolledToCenter ? 360 : 20;
      return { quads: [[100, y - 10, 200, y - 10, 200, y + 10, 100, y + 10]] };
    }
    if (method === 'DOM.getNodeForLocation') {
      // Sticky header occupies y < 80
      return { backendNodeId: params.y < 80 ? 900 : 500 };
    }
    if (method === 'DOM.resolveNode' && params.backendNodeId === 500) {
      return { object: { objectId: 'obj-target-500' } };
    }
    if (method === 'Runtime.callFunctionOn' && params.objectId === 'obj-target-500') {
      if (String(params.functionDeclaration).includes('scrollIntoView')) {
        scrollCalls += 1;
        scrolledToCenter = true;
        return { result: { value: true } };
      }
      return { result: { value: false } };
    }
    if (method === 'DOM.describeNode') {
      return { node: { nodeName: 'DIV', backendNodeId: params.backendNodeId, attributes: ['class', 'sticky-nav'] } };
    }
    return {};
  });
  sess1.axStore.getOrAssignRef(900, { sessionId: null, frameId: 'FRAME_MAIN', role: 'banner', name: 'TopNav' });
  const targetRef1 = sess1.axStore.getOrAssignRef(500, { sessionId: null, frameId: 'FRAME_MAIN', role: 'button', name: 'Publish' });
  bridge.sessions.set(target.lockKey, sess1);
  bridge._assertNoForbiddenFrames = async () => {};

  const node1 = { sessionId: null, frameId: 'FRAME_MAIN', backendDOMNodeId: 500, ref: targetRef1 };
  const res1 = await bridge._clickTargetNode(sess1, node1, { clickCount: 1, button: 'left', human: false }, ctx);
  assert.equal(scrollCalls, 1, 'should call center scrollIntoView exactly once on hit_mismatch');
  assert.equal(res1.y, 360, 'click should land at centered coordinate after self-heal');

  // Case 2: Already unblocked -> zero extra scrollIntoView calls
  scrollCalls = 0;
  const res2 = await bridge._clickTargetNode(sess1, node1, { clickCount: 1, button: 'left', human: false }, ctx);
  assert.equal(scrollCalls, 0, 'normal unblocked click must incur 0 scrollIntoView calls');
  assert.equal(res2.y, 360);

  // Case 3: Persistent centered modal still obscures after scroll -> throws hit_mismatch with blockerRef
  const modalRef = sess1.axStore.getOrAssignRef(901, { sessionId: null, frameId: 'FRAME_MAIN', role: 'dialog', name: 'ConfirmModal' });
  const sess2 = makeMockSession('cdp:9222:t_modal', async (method, params) => {
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 } };
    }
    if (method === 'DOM.getContentQuads') {
      return { quads: [[100, 350, 200, 350, 200, 370, 100, 370]] };
    }
    if (method === 'DOM.getNodeForLocation') {
      return { backendNodeId: 901 };
    }
    if (method === 'DOM.resolveNode') {
      return { object: { objectId: 'obj-m' } };
    }
    if (method === 'Runtime.callFunctionOn') {
      return { result: { value: String(params.functionDeclaration).includes('scrollIntoView') ? true : false } };
    }
    if (method === 'DOM.describeNode') {
      return { node: { nodeName: 'DIV', backendNodeId: params.backendNodeId, attributes: ['class', 'modal-mask'] } };
    }
    return {};
  });
  sess2.axStore = sess1.axStore;
  await assert.rejects(
    () => bridge._clickTargetNode(sess2, node1, { clickCount: 1, button: 'left', human: false }, ctx),
    (err) => {
      assert.ok(err instanceof CdpError);
      assert.equal(err.code, 'hit_mismatch');
      assert.equal(err.details.blockerRef, modalRef);
      assert.equal(err.details.blockerRole, 'dialog');
      assert.equal(err.details.blockerName, 'ConfirmModal');
      assert.match(err.message, new RegExp(modalRef));
      assert.match(err.message, /ConfirmModal/);
      return true;
    },
  );
});

test('buildVisibleTextCollectorSource: filters opacity:0, respects display:contents, pierces Open Shadow DOM, preserves inline spans, skips HUD, and falls back on overflow', () => {
  const makeWin = () => ({
    getComputedStyle(el) {
      return el._cs || { display: 'block', visibility: 'visible', opacity: '1' };
    },
  });
  const win = makeWin();
  const doc = { nodeType: 9, defaultView: win, body: null };

  const mkEl = (tag, opts = {}) => {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: opts.id || '',
      ownerDocument: doc,
      parentElement: null,
      childNodes: [],
      shadowRoot: null,
      _cs: {
        display: opts.display || (['SPAN', 'B', 'A'].includes(tag.toUpperCase()) ? 'inline' : 'block'),
        visibility: opts.visibility || 'visible',
        opacity: opts.opacity !== undefined ? String(opts.opacity) : '1',
      },
      _root: opts.root || doc,
      getRootNode() {
        return this._root;
      },
      checkVisibility({ checkOpacity = false, checkVisibilityCSS = false } = {}) {
        // Mirror Chromium checkVisibility spec: display:contents returns false!
        if (this._cs.display === 'none' || this._cs.display === 'contents') return false;
        if (checkVisibilityCSS && (this._cs.visibility === 'hidden' || this._cs.visibility === 'collapse')) return false;
        if (checkOpacity && parseFloat(this._cs.opacity) === 0) return false;
        let cur = this.parentElement || (this._root && this._root.host) || null;
        while (cur) {
          if (cur._cs.display === 'none') return false;
          if (checkOpacity && parseFloat(cur._cs.opacity) === 0) return false;
          cur = cur.parentElement || (cur._root && cur._root.host) || null;
        }
        return true;
      },
      append(...kids) {
        for (const k of kids) {
          if (typeof k === 'string') {
            this.childNodes.push({
              nodeType: 3,
              nodeValue: k,
              parentElement: this,
              getRootNode: () => this._root,
            });
          } else {
            k.parentElement = this;
            k._root = this._root;
            this.childNodes.push(k);
          }
        }
        return this;
      },
    };
    return el;
  };

  const body = mkEl('body');
  doc.body = body;
  body.innerText = 'FALLBACK_INNER_TEXT';

  // 1. Inline span concatenation
  body.append(mkEl('h1').append('Order #', mkEl('span').append('12345')));
  // 2. Pre-rendered opacity:0 success banner (must NOT appear)
  body.append(mkEl('div', { opacity: 0 }).append('PRE_RENDERED_SUCCESS'));
  // 3. display:contents inside visible parent (MUST appear)
  body.append(mkEl('div', { display: 'contents' }).append('CONTENTS_VISIBLE'));
  // 4. display:contents inside opacity:0 ancestor (must NOT appear)
  body.append(mkEl('div', { opacity: 0 }).append(mkEl('div', { display: 'contents' }).append('CONTENTS_HIDDEN')));
  // 5. Open ShadowRoot visible toast (MUST appear)
  const toastHost = mkEl('my-toast');
  const shadowRoot = { nodeType: 11, host: toastHost, childNodes: [] };
  const shadowDiv = mkEl('div', { root: shadowRoot }).append('SHADOW_TOAST_OK');
  shadowRoot.childNodes.push(shadowDiv);
  toastHost.shadowRoot = shadowRoot;
  body.append(toastHost);
  // 6. Open ShadowRoot on opacity:0 host (must NOT appear)
  const hiddenToastHost = mkEl('my-toast', { opacity: 0 });
  const hiddenShadowRoot = { nodeType: 11, host: hiddenToastHost, childNodes: [] };
  hiddenShadowRoot.childNodes.push(mkEl('div', { root: hiddenShadowRoot }).append('HIDDEN_SHADOW_TOAST'));
  hiddenToastHost.shadowRoot = hiddenShadowRoot;
  body.append(hiddenToastHost);
  // 7. UACT HUD root and script (must NOT appear)
  body.append(mkEl('div', { id: HUD_ROOT_ID }).append('UACT 运行中'));
  body.append(mkEl('script').append('console.log("NO_SCRIPT")'));

  const collector = vm.runInNewContext(buildVisibleTextCollectorSource());
  const text = collector(doc);
  assert.match(text, /Order #12345/);
  assert.match(text, /CONTENTS_VISIBLE/);
  assert.match(text, /SHADOW_TOAST_OK/);
  assert.doesNotMatch(text, /PRE_RENDERED_SUCCESS/);
  assert.doesNotMatch(text, /CONTENTS_HIDDEN/);
  assert.doesNotMatch(text, /HIDDEN_SHADOW_TOAST/);
  assert.doesNotMatch(text, /UACT 运行中/);
  assert.doesNotMatch(text, /NO_SCRIPT/);

  // 8. Node budget overflow cleanly falls back to innerText
  const tinyCollector = vm.runInNewContext(buildVisibleTextCollectorSource({ maxNodes: 100 }));
  const hugeBody = mkEl('body');
  hugeBody.innerText = 'HUGE_FALLBACK_TEXT';
  for (let i = 0; i < 120; i++) hugeBody.append(mkEl('span').append(`x${i}`));
  const hugeDoc = { nodeType: 9, defaultView: win, body: hugeBody };
  assert.equal(tinyCollector(hugeDoc), 'HUGE_FALLBACK_TEXT');
});

test('CdpBridge: <select> mismatch echoes available options & captureScreenshot hides/restores HUD safely', async () => {
  const bridge = new CdpBridge({ env: {} });
  const target = { ok: true, kind: 'cdp', port: 9222, targetId: 't_sel', raw: 'cdp:9222:t_sel', lockKey: 'cdp:9222:t_sel' };
  const ctx = { remainingMs: () => 15_000 };

  // Part A: <select> mismatch warning includes up to 15 enabled options and omits disabled options
  const mockSelect = {
    tagName: 'SELECT',
    getAttribute: () => null,
    options: [
      { value: 'a', text: '  Draft  ', disabled: false },
      { value: 'b', text: 'Disabled Item', disabled: true },
      ...Array.from({ length: 18 }, (_, i) => ({ value: `v${i}`, text: `Category ${i + 1}`, disabled: false })),
    ],
  };

  const sess = makeMockSession(target.lockKey, async (method, params) => {
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 } };
    }
    if (method === 'DOM.getContentQuads') {
      return { quads: [[10, 10, 100, 10, 100, 40, 10, 40]] };
    }
    if (method === 'DOM.getNodeForLocation') {
      return { backendNodeId: 700 };
    }
    if (method === 'DOM.resolveNode') {
      return { object: { objectId: 'obj-sel-700' } };
    }
    if (method === 'Runtime.callFunctionOn' && params.objectId === 'obj-sel-700') {
      const fn = vm.runInNewContext(`(${params.functionDeclaration})`);
      const args = (params.arguments || []).map((a) => a.value);
      return { result: { value: fn.apply(mockSelect, args) } };
    }
    return {};
  });
  const selRef = sess.axStore.getOrAssignRef(700, { sessionId: null, frameId: 'FRAME_MAIN', role: 'combobox', name: 'Category' });
  bridge.sessions.set(target.lockKey, sess);
  bridge._assertNoForbiddenFrames = async () => {};

  const rFill = await bridge.actUnlocked(
    target,
    { steps: [{ op: 'fill', ref: selRef, value: 'NonExistentChoice' }] },
    ctx,
  );
  assert.equal(rFill.ok, true);
  const w = rFill.results[0].warning || '';
  assert.match(w, /No <option> matched "NonExistentChoice"/);
  assert.match(w, /Available options \(15\/19\):/);
  assert.match(w, /"Draft"/);
  assert.match(w, /"Category 14"/);
  assert.doesNotMatch(w, /Disabled Item/);
  assert.doesNotMatch(w, /"Category 15"/);

  // Part B: captureScreenshot hides HUD before Page.captureScreenshot and restores in finally (including on error)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-v28-shot-'));
  const shotPath = path.join(tmpDir, 'clean.png');
  const bridgeWithRoot = new CdpBridge({ env: { UACT_SCREENSHOT_DIR: tmpDir } });
  const order = [];
  let failShot = false;
  const sessHud = makeMockSession('cdp:9222:t_hud', async (method, params) => {
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '');
      if (expr.includes('setVisible(false)')) order.push('hud:hide');
      else if (expr.includes('setVisible(true)')) order.push('hud:show');
      return { result: { value: { ok: true } } };
    }
    if (method === 'Page.captureScreenshot') {
      order.push('cdp:captureScreenshot');
      if (failShot) throw new Error('boom');
      return { data: Buffer.from('PNGDATA').toString('base64') };
    }
    return {};
  });
  sessHud.hudEnabled = true;
  bridgeWithRoot.sessions.set('cdp:9222:t_hud', sessHud);
  bridgeWithRoot._assertNoForbiddenFrames = async () => {};
  const hudTarget = { ok: true, kind: 'cdp', port: 9222, targetId: 't_hud', raw: 'cdp:9222:t_hud', lockKey: 'cdp:9222:t_hud' };

  try {
    const shotRes = await bridgeWithRoot.snapUnlocked(hudTarget, { noSnap: true, screenshotPath: shotPath }, ctx);
    assert.equal(shotRes.ok, true);
    assert.deepEqual(order, ['hud:hide', 'cdp:captureScreenshot', 'hud:show']);

    // Failure path still restores HUD!
    order.length = 0;
    failShot = true;
    await assert.rejects(() => bridgeWithRoot.snapUnlocked(hudTarget, { noSnap: true, screenshotPath: shotPath }, ctx), /boom/);
    assert.deepEqual(order, ['hud:hide', 'cdp:captureScreenshot', 'hud:show']);

    // When HUD is not mounted (hudEnabled=false), zero HUD calls happen
    order.length = 0;
    failShot = false;
    sessHud.hudEnabled = false;
    await bridgeWithRoot.snapUnlocked(hudTarget, { noSnap: true, screenshotPath: shotPath }, ctx);
    assert.deepEqual(order, ['cdp:captureScreenshot']);

    // Direct setHudVisible check when mounted HUD expression sets host.style.display
    const fakeHost = { id: HUD_ROOT_ID, style: { display: '' }, get offsetHeight() { return 10; } };
    const exprRes = vm.runInNewContext(
      `(() => {
        const globalThis = {};
        const document = { getElementById: () => fakeHost };
        globalThis.__uactHudState = { host: fakeHost, setVisible(v) { fakeHost.style.display = v ? '' : 'none'; void fakeHost.offsetHeight; } };
        globalThis.__uactHudState.setVisible(false);
        const hidden = fakeHost.style.display;
        globalThis.__uactHudState.setVisible(true);
        return { hidden, restored: fakeHost.style.display };
      })()`,
      { fakeHost },
    );
    assert.equal(exprRes.hidden, 'none');
    assert.equal(exprRes.restored, '');
    assert.match(buildEnsureHudExpression(), /setVisible\(visible\)/);
    assert.equal((await setHudVisible({ closed: true, hudEnabled: true }, false)).ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
