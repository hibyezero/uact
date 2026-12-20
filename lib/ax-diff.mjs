import crypto from 'node:crypto';
import { MAX_RESPONSE_BYTES, truncateText } from './config.mjs';

const BOOT_NONCE = crypto.randomBytes(3).toString('hex');
let globalFrameEpoch = 0;

function nextFrameEpoch() {
  globalFrameEpoch += 1;
  return globalFrameEpoch;
}

const ALWAYS_SKIP_ROLES = new Set([
  'InlineTextBox',
]);

const COLLAPSE_ROLES = new Set([
  'generic',
  'none',
  'presentation',
  'LayoutTable',
  'LayoutTableRow',
  'LayoutTableCell',
]);

const INTERESTING_PROPS = new Set([
  'disabled',
  'checked',
  'selected',
  'expanded',
  'focused',
  'readonly',
  'required',
  'pressed',
  'level',
  'placeholder',
  'editable',
  'multiline',
  'protected',
]);

const FORM_INTERACTIVE_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'spinbutton',
  'slider',
  'button',
  'menuitem',
  'PopUpButton',
  'MenuListPopup',
  'FileUploadButton',
  'date',
  'DateTime',
  'InputTime',
  'time',
  'ColorWell',
  'alert',
  'LabelText',
  'heading',
  'legend',
]);

function extractProp(axVal) {
  if (!axVal) return '';
  if (typeof axVal.value === 'string') return axVal.value;
  if (typeof axVal.value === 'number' || typeof axVal.value === 'boolean') return String(axVal.value);
  return '';
}

function isProtectedAxNode(node, role, states, rawValue = '') {
  if (states.includes('protected')) return true;
  const lowRole = String(role || '').toLowerCase();
  if (lowRole === 'password') return true;
  if (Array.isArray(node?.properties)) {
    for (const p of node.properties) {
      if (!p) continue;
      if (p.name === 'protected' && p.value?.value === true) return true;
      if (p.name === 'inputType' && String(p.value?.value || '').toLowerCase() === 'password') return true;
    }
  }
  // Chromium 158+ often exposes <input type="password"> as textbox with bullet-masked value (•••)
  if (lowRole === 'textbox' && /^[\u2022\u25CF]{2,}$/.test(String(rawValue || ''))) {
    return true;
  }
  return false;
}

function extractStates(node) {
  const states = [];
  if (!Array.isArray(node.properties)) return states;
  for (const p of node.properties) {
    if (!p || !INTERESTING_PROPS.has(p.name)) continue;
    const v = p.value?.value;
    if (v === true) states.push(p.name);
    else if (typeof v === 'string' && v && v !== 'false') states.push(`${p.name}=${v}`);
    else if (typeof v === 'number') states.push(`${p.name}=${v}`);
  }
  states.sort();
  return states;
}

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;

function escapeOneLine(str, maxLen = 160) {
  const clean = String(str)
    .replace(ZERO_WIDTH_RE, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen) + '…';
}

export function makeFrameKey(sessionId, frameId) {
  return `${sessionId || 'main'}|${frameId || 'root'}`;
}

export class TargetAxStore {
  constructor({ maxSnapshots = 5, maxBackendRefs = 10_000 } = {}) {
    this.maxSnapshots = maxSnapshots;
    this.maxBackendRefs = maxBackendRefs;
    this.bootNonce = BOOT_NONCE;
    this.docEpoch = nextFrameEpoch();
    this.snapSeq = 0;
    this.nextNodeNum = 1;

    // Per-frame monotonic epochs so reloading one iframe never invalidates main-frame refs
    this.frameEpochs = new Map(); // frameKey -> epoch
    // Composite key `${frameKey}|${backendDOMNodeId}` -> { num, frameKey, sessionId, frameId, backendDOMNodeId, epoch }
    this.compositeToEntry = new Map();
    this.numToEntry = new Map(); // num -> entry
    this.snapshots = [];
    this.refCapReached = false;
  }

  _getFrameEpoch(frameKey) {
    let ep = this.frameEpochs.get(frameKey);
    if (ep === undefined) {
      ep = nextFrameEpoch();
      this.frameEpochs.set(frameKey, ep);
    }
    return ep;
  }

  // Full document reset (main-frame navigation) invalidates main + all child frames
  resetDocument() {
    this.docEpoch = nextFrameEpoch();
    this.frameEpochs.clear();
    this.compositeToEntry.clear();
    this.numToEntry.clear();
    this.snapshots = [];
    this.refCapReached = false;
  }

  // Invalidate a single child frame without touching main frame or sibling frames
  invalidateFrame(sessionId, frameId) {
    const fKey = makeFrameKey(sessionId, frameId);
    this.frameEpochs.set(fKey, nextFrameEpoch());
    for (const [compKey, entry] of this.compositeToEntry.entries()) {
      if (entry.frameKey === fKey) {
        this.compositeToEntry.delete(compKey);
        this.numToEntry.delete(entry.num);
      }
    }
  }

  // Invalidate all frames owned by a specific CDP sessionId (e.g. child OOPIF DOM.documentUpdated)
  invalidateSession(sessionId) {
    const sid = sessionId || 'main';
    for (const fKey of [...this.frameEpochs.keys()]) {
      if (fKey.startsWith(`${sid}|`)) {
        this.frameEpochs.set(fKey, nextFrameEpoch());
      }
    }
    for (const [compKey, entry] of this.compositeToEntry.entries()) {
      if ((entry.sessionId || 'main') === sid) {
        this.compositeToEntry.delete(compKey);
        this.numToEntry.delete(entry.num);
      }
    }
  }

  getOrAssignRef(backendDOMNodeId, { sessionId = null, frameId = 'root', role = null, name = null } = {}) {
    if (!Number.isInteger(backendDOMNodeId) || backendDOMNodeId <= 0) return null;
    const fKey = makeFrameKey(sessionId, frameId);
    const epoch = this._getFrameEpoch(fKey);
    const compKey = `${fKey}|${backendDOMNodeId}`;
    const existing = this.compositeToEntry.get(compKey);
    if (existing && existing.epoch === epoch) {
      if (role) existing.role = role;
      if (typeof name === 'string') existing.name = name;
      return `b${this.bootNonce}_${epoch}:${existing.num}`;
    }

    if (this.compositeToEntry.size >= this.maxBackendRefs) {
      const oldestKey = this.compositeToEntry.keys().next().value;
      const oldest = this.compositeToEntry.get(oldestKey);
      this.compositeToEntry.delete(oldestKey);
      if (oldest) this.numToEntry.delete(oldest.num);
      this.refCapReached = true;
    }

    const num = this.nextNodeNum++;
    const entry = {
      num,
      frameKey: fKey,
      sessionId: sessionId || null,
      frameId: frameId || 'root',
      backendDOMNodeId,
      epoch,
      role: role || null,
      name: typeof name === 'string' ? name : '',
    };
    this.compositeToEntry.set(compKey, entry);
    this.numToEntry.set(num, entry);
    return `b${this.bootNonce}_${epoch}:${num}`;
  }

  lookupBackendNode(backendDOMNodeId, { sessionId = null, frameId = 'root' } = {}) {
    if (!Number.isInteger(backendDOMNodeId) || backendDOMNodeId <= 0) return null;
    const sid = sessionId || null;
    const fKey = makeFrameKey(sid, frameId);
    const exact = this.compositeToEntry.get(`${fKey}|${backendDOMNodeId}`);
    if (exact && this.frameEpochs.get(exact.frameKey) === exact.epoch) {
      return {
        ref: `b${this.bootNonce}_${exact.epoch}:${exact.num}`,
        role: exact.role || null,
        name: exact.name || '',
      };
    }
    for (const entry of this.compositeToEntry.values()) {
      if (
        entry.sessionId === sid &&
        entry.backendDOMNodeId === backendDOMNodeId &&
        this.frameEpochs.get(entry.frameKey) === entry.epoch
      ) {
        return {
          ref: `b${this.bootNonce}_${entry.epoch}:${entry.num}`,
          role: entry.role || null,
          name: entry.name || '',
        };
      }
    }
    return null;
  }

  resolveRef(refStr) {
    const m = /^b([0-9a-f]+)_(\d+):(\d+)$/.exec(String(refStr || '').trim());
    if (!m) {
      return { ok: false, code: 'ref_not_found', message: `Invalid browser ref format: ${refStr}` };
    }
    const nonce = m[1];
    const epoch = Number.parseInt(m[2], 10);
    const num = Number.parseInt(m[3], 10);
    if (nonce !== this.bootNonce) {
      return {
        ok: false,
        code: 'stale_ref',
        message: `Ref ${refStr} belongs to a previous gateway session. Take a fresh snap.`,
      };
    }
    const entry = this.numToEntry.get(num);
    if (!entry) {
      // Check if epoch belongs to an invalidated frame
      const currentEpochs = new Set(this.frameEpochs.values());
      const code = currentEpochs.has(epoch) ? 'ref_not_found' : 'stale_ref';
      return {
        ok: false,
        code,
        message: `Ref ${refStr} is stale or no longer exists. Take a fresh snap.`,
      };
    }
    const liveEpoch = this.frameEpochs.get(entry.frameKey);
    if (entry.epoch !== epoch || liveEpoch !== epoch) {
      return {
        ok: false,
        code: 'stale_ref',
        message: `Ref ${refStr} belongs to stale frame epoch ${epoch} (current: ${liveEpoch}). Take a fresh snap.`,
      };
    }
    return {
      ok: true,
      sessionId: entry.sessionId,
      frameId: entry.frameId,
      backendDOMNodeId: entry.backendDOMNodeId,
      docEpoch: epoch,
    };
  }

  snapshotCount() {
    return this.snapshots.length;
  }

  getLastProjection() {
    for (let i = this.snapshots.length - 1; i >= 0; i--) {
      const s = this.snapshots[i];
      if (s.docEpoch === this.docEpoch) {
        return {
          query: s.query || null,
          maxElements: s.maxElements,
          tail: Boolean(s.tail),
          forms: Boolean(s.forms),
          frame: s.frame || null,
        };
      }
    }
    return null;
  }

  // Backward-compatible single-frame entrypoint
  buildSnapshot(axNodes, opts = {}) {
    return this.buildMultiFrameSnapshot(
      [{ sessionId: null, frameId: opts.frameId || 'root', label: null, nodes: axNodes || [] }],
      opts,
    );
  }

  // Multi-frame AX merger: prefixes nodeIds per frameKey so child frame nodeId="1" NEVER collides with main frame!
  buildMultiFrameSnapshot(frameTrees, { since = null, query = null, maxElements = 250, tail = false, forms = false, frame = null, url = '', title = '' } = {}) {
    const rawFrameTrees = Array.isArray(frameTrees) ? frameTrees : [];
    const normFrame = typeof frame === 'string' && frame.trim() ? frame.trim() : null;
    let activeFrameTrees = rawFrameTrees;
    if (normFrame) {
      const fl = normFrame.toLowerCase();
      if (fl === 'main') {
        activeFrameTrees = rawFrameTrees.slice(0, 1);
      } else if (fl === 'iframe' || fl === 'child' || fl === 'iframes') {
        activeFrameTrees = rawFrameTrees.slice(1);
      } else if (/^\d+$/.test(fl)) {
        const idx = Number.parseInt(fl, 10);
        activeFrameTrees = idx >= 0 && idx < rawFrameTrees.length ? [rawFrameTrees[idx]] : [];
      } else {
        activeFrameTrees = rawFrameTrees.filter((ft) => {
          const hay = `${ft.label || ''} ${ft.frameId || ''}`.toLowerCase();
          return hay.includes(fl);
        });
      }
    }

    const allItems = [];

    for (const ft of activeFrameTrees) {
      const sessionId = ft.sessionId || null;
      const frameId = ft.frameId || 'root';
      const fKey = makeFrameKey(sessionId, frameId);
      const rawNodes = Array.isArray(ft.nodes) ? ft.nodes : [];
      if (rawNodes.length === 0) continue;

      // Prefix all nodeIds/childIds with frameKey so trees never cross-wire
      const nodeMap = new Map();
      const childToParent = new Map();
      for (const n of rawNodes) {
        const prefId = `${fKey}:${n.nodeId}`;
        const prefChildren = Array.isArray(n.childIds) ? n.childIds.map((c) => `${fKey}:${c}`) : [];
        nodeMap.set(prefId, { ...n, _prefId: prefId, _prefChildren: prefChildren });
        for (const cid of prefChildren) childToParent.set(cid, prefId);
      }

      const roots = [...nodeMap.values()].filter((n) => !childToParent.has(n._prefId));
      const visited = new Set();

      // Emit an explicit section marker for child frames so agents can see iframe boundaries clearly
      let baseDepth = 0;
      let frameAncestors = [];
      if (ft.label) {
        const hdrIdx = allItems.length;
        const hdrLine = `- [iframe ${ft.label}]`;
        allItems.push({
          idx: hdrIdx,
          depth: 0,
          role: 'iframe',
          name: ft.label,
          value: '',
          states: [],
          sessionId,
          frameId,
          frameKey: fKey,
          backendId: null,
          parentBackendId: 0,
          ref: null,
          line: hdrLine,
          sig: JSON.stringify(['iframe', ft.label]),
          ancestors: [],
          key: `frame:${fKey}`,
        });
        baseDepth = 1;
        frameAncestors = [hdrIdx];
      }

      const walk = (prefId, depth, parentBackendId, ancestorIndices, inEditable = false, inProtected = false) => {
        if (visited.has(prefId)) return;
        visited.add(prefId);
        const node = nodeMap.get(prefId);
        if (!node) return;

        const role = extractProp(node.role) || 'unknown';
        const rawName = escapeOneLine(extractProp(node.name));
        const rawValue = escapeOneLine(extractProp(node.value));
        const rawStates = extractStates(node);
        const selfProtected = isProtectedAxNode(node, role, rawStates, rawValue);
        const isProtected = selfProtected || inProtected;
        const name = inProtected && (role === 'StaticText' || role === 'staticText') && rawName
          ? '[REDACTED]'
          : rawName;
        const value = isProtected && rawValue ? '[REDACTED]' : rawValue;
        const selfEditable = rawStates.some((s) => s === 'editable' || s.startsWith('editable='));
        // Only emit editable/multiline on the root editable container so inner contenteditable descendants collapse cleanly
        const states = inEditable
          ? rawStates.filter((s) => s !== 'editable' && !s.startsWith('editable=') && s !== 'multiline')
          : rawStates;
        if (selfProtected && !states.includes('protected')) {
          states.push('protected');
          states.sort();
        }
        const nextInEditable = inEditable || selfEditable;
        const nextInProtected = isProtected;
        const backendId = Number.isInteger(node.backendDOMNodeId) && node.backendDOMNodeId > 0
          ? node.backendDOMNodeId
          : null;

        const isIgnored = Boolean(node.ignored) || ALWAYS_SKIP_ROLES.has(role);
        const isEmptyWrapper = COLLAPSE_ROLES.has(role) && !name && !value && states.length === 0;
        const isEmptyStaticText = (role === 'StaticText' || role === 'staticText') && !name && !value && states.length === 0;
        const children = node._prefChildren;

        if (isIgnored || isEmptyWrapper || isEmptyStaticText) {
          const nextParentBackend = backendId ?? parentBackendId;
          for (const cid of children) {
            walk(cid, depth, nextParentBackend, ancestorIndices, nextInEditable, nextInProtected);
          }
          return;
        }

        const ref = backendId ? this.getOrAssignRef(backendId, { sessionId, frameId, role, name }) : null;
        const attrs = [];
        if (value) attrs.push(`value=${JSON.stringify(value)}`);
        for (const s of states) attrs.push(s);
        const attrSuffix = attrs.length > 0 ? ` [${attrs.join(' ')}]` : '';
        const indent = '  '.repeat(Math.min(depth, 16));
        const refPart = ref ? `[${ref}] ` : '';
        const namePart = name ? ` ${JSON.stringify(name)}` : '';
        const line = `${indent}- ${refPart}${role}${namePart}${attrSuffix}`;
        const sig = JSON.stringify([fKey, role, name, value, states]);

        const idx = allItems.length;
        allItems.push({
          idx,
          depth,
          role,
          name,
          value,
          states,
          sessionId,
          frameId,
          frameKey: fKey,
          backendId,
          parentBackendId: parentBackendId ?? 0,
          ref,
          line,
          sig,
          ancestors: ancestorIndices,
        });

        const nextAncestors = [...ancestorIndices, idx];
        const nextParentBackend = backendId ?? parentBackendId;
        for (const cid of children) {
          walk(cid, depth + 1, nextParentBackend, nextAncestors, nextInEditable, nextInProtected);
        }
      };

      for (const r of roots) {
        walk(r._prefId, baseDepth, 0, frameAncestors, false, false);
      }
    }

    // Assign globally unique semantic diff keys scoped by frameKey
    const siblingCounters = new Map();
    for (const item of allItems) {
      if (item.key) continue;
      if (item.backendId) {
        item.key = `bn:${item.frameKey}:${item.backendId}`;
      } else {
        const base = `tx:${item.frameKey}:${item.parentBackendId}:${item.role}`;
        const ord = siblingCounters.get(base) || 0;
        siblingCounters.set(base, ord + 1);
        item.key = `${base}:${ord}`;
      }
    }

    const totalElements = allItems.length;
    let projected = allItems;
    const useForms = Boolean(forms);
    if (useForms) {
      const formKeep = new Set();
      for (const item of allItems) {
        if (item.role === 'iframe') continue;
        const isFormRole = FORM_INTERACTIVE_ROLES.has(item.role);
        const hasFormState = item.states.some((s) =>
          s === 'editable' || s.startsWith('editable=') || s === 'required' || s === 'checked' || s.startsWith('checked='),
        );
        if (isFormRole || hasFormState) {
          formKeep.add(item.idx);
          for (const a of item.ancestors) {
            if (allItems[a]?.role === 'iframe') formKeep.add(a);
          }
        }
      }
      projected = allItems.filter((item) => formKeep.has(item.idx));
    }

    const normQuery = typeof query === 'string' && query.trim() ? query.trim() : null;
    if (normQuery) {
      const terms = normQuery.split('|').map((t) => t.trim().toLowerCase()).filter(Boolean);
      const keep = new Set();
      const baseSet = useForms ? new Set(projected.map((item) => item.idx)) : null;
      for (const item of projected) {
        const hay = `${item.role} ${item.name} ${item.value} ${item.states.join(' ')}`.toLowerCase();
        if (terms.some((t) => hay.includes(t))) {
          keep.add(item.idx);
          for (const a of item.ancestors) {
            if (!baseSet || baseSet.has(a) || allItems[a]?.role === 'iframe') keep.add(a);
          }
        }
      }
      projected = allItems.filter((item) => keep.has(item.idx));
    }

    const cap = Math.max(1, Number.isInteger(maxElements) ? maxElements : 250);
    const useTail = Boolean(tail);
    const elementTruncated = projected.length > cap;
    let kept = projected;
    let splitHeadCount = 0;
    let splitTailCount = 0;
    let omittedCount = 0;
    if (elementTruncated) {
      if (useTail) {
        kept = projected.slice(-cap);
      } else {
        splitTailCount = Math.floor(cap * 0.2);
        splitHeadCount = cap - splitTailCount;
        if (splitTailCount > 0) {
          omittedCount = projected.length - cap;
          kept = [...projected.slice(0, splitHeadCount), ...projected.slice(-splitTailCount)];
        } else {
          kept = projected.slice(0, cap);
        }
      }
    }

    const entries = new Map();
    const orderedKeys = [];
    for (const item of kept) {
      let k = item.key;
      if (entries.has(k)) {
        let dup = 1;
        while (entries.has(`${k}#${dup}`)) dup++;
        k = `${k}#${dup}`;
      }
      entries.set(k, { line: item.line, sig: item.sig, ref: item.ref });
      orderedKeys.push(k);
    }

    this.snapSeq += 1;
    const snapshotId = `bs${String(this.snapSeq).padStart(6, '0')}`;
    const currentSnap = {
      snapshotId,
      docEpoch: this.docEpoch,
      query: normQuery,
      maxElements: cap,
      tail: useTail,
      forms: useForms,
      frame: normFrame,
      orderedKeys,
      entries,
    };

    const sameSnapProjection = (s) =>
      s.docEpoch === this.docEpoch &&
      s.query === normQuery &&
      s.maxElements === cap &&
      Boolean(s.tail) === useTail &&
      Boolean(s.forms) === useForms &&
      (s.frame || null) === normFrame;

    let sinceStatus = 'full';
    let baseline = null;
    if (since) {
      if (since === 'latest') {
        for (let i = this.snapshots.length - 1; i >= 0; i--) {
          const s = this.snapshots[i];
          if (sameSnapProjection(s)) {
            baseline = s;
            break;
          }
        }
      } else {
        const found = this.snapshots.find((s) => s.snapshotId === since);
        if (found && sameSnapProjection(found)) {
          baseline = found;
        }
      }
      sinceStatus = baseline ? 'diff' : 'fallback_full';
    }

    this.snapshots.push(currentSnap);
    if (this.snapshots.length > this.maxSnapshots) {
      this.snapshots.shift();
    }

    const frameSummary = rawFrameTrees.length > 1
      ? `frame_list=[${rawFrameTrees.map((ft, idx) => `${idx}:${escapeOneLine(ft.label || 'main', 28)}(${Array.isArray(ft.nodes) ? ft.nodes.length : 0})`).join(', ')}]`
      : null;

    const header = [
      `snapshot_id=${snapshotId} doc_epoch=${this.docEpoch} elements=${kept.length}/${totalElements} since_status=${sinceStatus}`,
      rawFrameTrees.length > 1 ? `frames=${activeFrameTrees.length}/${rawFrameTrees.length}` : null,
      frameSummary,
      useForms ? 'forms=true' : null,
      normFrame ? `frame=${normFrame}` : null,
      url ? `url=${url}` : null,
      title ? `title=${JSON.stringify(title)}` : null,
      elementTruncated
        ? `truncated_elements=true (maxElements=${cap}${useTail ? ', tail=true' : splitTailCount > 0 ? ', split=80/20' : ''})`
        : null,
      this.refCapReached ? `ref_cap_warning=true` : null,
    ].filter(Boolean).join(' ');

    let bodyLines = [];
    let diffStats = null;
    if (baseline) {
      let added = 0;
      let changed = 0;
      let removed = 0;
      for (const k of orderedKeys) {
        const cur = entries.get(k);
        const prev = baseline.entries.get(k);
        if (!prev) {
          added++;
          bodyLines.push(`+ ${cur.line.trimStart()}`);
        } else if (prev.sig !== cur.sig) {
          changed++;
          bodyLines.push(`~ ${cur.line.trimStart()}`);
        }
      }
      for (const k of baseline.orderedKeys) {
        if (!entries.has(k)) {
          removed++;
          const prev = baseline.entries.get(k);
          bodyLines.push(`- ${prev.line.trimStart()}`);
        }
      }
      diffStats = { since: baseline.snapshotId, added, changed, removed };
      if (bodyLines.length === 0) {
        bodyLines.push(`since ${baseline.snapshotId}: no change` +
          (elementTruncated ? ' in returned subset only (truncated)' : ''));
      } else {
        bodyLines.unshift(`since ${baseline.snapshotId}: +${added} ~${changed} -${removed}`);
      }
    } else {
      bodyLines = orderedKeys.map((k) => entries.get(k).line);
      if (omittedCount > 0 && splitHeadCount > 0 && splitHeadCount < bodyLines.length) {
        bodyLines.splice(
          splitHeadCount,
          0,
          `... (${omittedCount} elements omitted; showing first ${splitHeadCount} + last ${splitTailCount} of ${projected.length}; use --query / --forms / --tail / --limit to narrow) ...`,
        );
      }
    }

    const rawText = `${header}\n\n${bodyLines.join('\n')}`;
    const { text, truncated: byteTruncated } = truncateText(rawText, MAX_RESPONSE_BYTES);

    return {
      snapshotId,
      docEpoch: this.docEpoch,
      sinceStatus,
      diffStats,
      totalElements,
      returnedElements: kept.length,
      coverage: elementTruncated || byteTruncated ? 'partial' : 'projection',
      truncated: elementTruncated || byteTruncated,
      text,
    };
  }
}
