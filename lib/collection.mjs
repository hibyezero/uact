import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { resolveInstanceAlias, parseTarget } from './config.mjs';
import { requireThat, checkRecipe, inPage, readBatch } from './list-reader.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const fileName = index => String(index).padStart(6, '0') + '.json';

function readCheckpoint(file) {
  requireThat(fs.lstatSync(file, { throwIfNoEntry: false })?.isFile(), 'bad_checkpoint');
  try { return readJSON(file); }
  catch (e) {
    if (e instanceof SyntaxError) requireThat(false, 'bad_checkpoint');
    throw e;
  }
}

// Publish complete files without replacing an existing checkpoint from another worker.
function commit(file, value) {
  const temp = file + '.' + randomUUID() + '.part';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.linkSync(temp, file);
  } catch (e) {
    if (e.code === 'EEXIST') requireThat(false, 'checkpoint_conflict');
    throw e;
  } finally { fs.unlinkSync(temp); }
}

function checkpoint(workspace, job, instance, spec, resume) {
  const dir = path.join(workspace, job + '.data');
  const { maxSteps, limit, ...source } = spec;
  const fingerprint = digest([1, instance, source]);
  const meta = path.join(dir, 'source.json');
  if (!resume) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (e) {
      if (e.code === 'EEXIST') requireThat(false, 'job_exists_use_resume');
      throw e;
    }
    commit(meta, { fingerprint });
  }
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  requireThat(stat, 'checkpoint_not_found');
  requireThat(stat.isDirectory() && readCheckpoint(meta)?.fingerprint === fingerprint, 'source_changed');
  const seen = new Set();
  let pages = 0;
  const read = i => {
    const batch = readCheckpoint(path.join(dir, fileName(i)));
    requireThat(batch?.index === i && Array.isArray(batch.rows) && batch.rows.length &&
      batch.check === digest([fingerprint, i, batch.rows]), 'bad_checkpoint');
    return batch.rows;
  };
  for (const file of fs.readdirSync(dir).filter(f => /^\d{6}\.json$/.test(f)).sort()) {
    requireThat(file === fileName(++pages), 'checkpoint_gap');
    for (const row of read(pages)) {
      requireThat(row[spec.key] && !seen.has(row[spec.key]), 'bad_checkpoint');
      seen.add(row[spec.key]);
    }
  }
  return {
    get total() { return seen.size; },
    get pages() { return pages; },
    read,
    append(rows) {
      requireThat(!fs.existsSync(path.join(dir, fileName(pages + 1))), 'checkpoint_conflict');
      const fresh = new Map();
      for (const row of rows) {
        const id = row[spec.key];
        requireThat(typeof id === 'string' && id.length > 0, 'missing_row_key');
        if (!seen.has(id)) fresh.set(id, row);
      }
      const take = [...fresh.values()].slice(0, Math.max(0, limit - seen.size));
      if (take.length) {
        const index = pages + 1;
        commit(path.join(dir, fileName(index)), { index, rows: take, check: digest([fingerprint, index, take]) });
        pages = index;
        for (const row of take) seen.add(row[spec.key]);
      }
      return { added: take.length, skippedByLimit: fresh.size - take.length };
    },
  };
}

export class Collection {
  constructor({ workspace, instance, 'pin-instance': pinInstance = false }, api, sleep = wait) {
    requireThat(typeof instance === 'string' && instance.trim(), 'instance_required');
    this.instance = instance;
    this.pinInstance = pinInstance;
    if (pinInstance) requireThat(/^[a-zA-Z0-9_-]{4,32}$/.test(instance), 'raw_instance_id_required');
    this.workspace = fs.realpathSync(workspace);
    this.api = api;
    this.sleep = sleep;
    this.jobs = new Map();
    this.starting = new Set();
  }

  async call(route, params) {
    const r = await this.api('POST', route, params, { timeoutMs: 30000 });
    if (!r.ok || r.data?.ok !== true) requireThat(false, r.data?.error?.code || 'gateway_error');
    if (params.target && r.data.target !== undefined) requireThat(r.data.target === params.target, 'target_mismatch');
    return r.data;
  }

  async checkPage(t) {
    const snap = await this.call('/snap', { target: t.target, maxElements: 1 });
    requireThat(!snap.challengeHint, 'human_required');
  }

  job(id) {
    const task = this.jobs.get(id);
    requireThat(task, 'unknown_task');
    return task;
  }

  async start(name, resume = false) {
    requireThat(typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) &&
      !/^(con|prn|aux|nul|com\d|lpt\d)$/.test(name), 'bad_job');
    requireThat(!this.starting.has(name) && ![...this.jobs.values()].some(j => j.name === name), 'task_busy');
    const recipe = path.join(this.workspace, name + '.json');
    const file = fs.lstatSync(recipe, { throwIfNoEntry: false });
    requireThat(file, 'recipe_not_found');
    requireThat(file.isFile(), 'bad_recipe');
    const spec = checkRecipe(readJSON(recipe));
    const { input, instanceId: instance } = resolveInstanceAlias(this.instance, process.env.UACT_RUNTIME_DIR);
    if (this.pinInstance) requireThat(instance === this.instance, 'instance_pin_mismatch');
    requireThat(/^[a-zA-Z0-9_-]{4,32}$/.test(instance), 'bad_instance');
    const store = checkpoint(this.workspace, name, instance, spec, resume);
    const id = randomUUID();
    const task = { id, name, store, spec, steps: 0, stalls: 0, reason: 'ready', slot: '__uact_' + id,
      passKeys: new Set() }; // Replaying a checkpoint can make progress without adding saved rows.
    if (store.total < spec.limit) {
      this.starting.add(name);
      try {
        // The gateway resolves the label once. Sending an already resolved ID could hit another alias.
        const opened = await this.call('/open-tab', { instanceId: input, requireInstanceId: true, active: false, url: spec.url });
        const t = parseTarget(opened.target);
        requireThat(t.ok && t.kind === 'ext' && t.instanceId === instance &&
          Number.isSafeInteger(t.tabId) && t.tabId > 0 && t.raw === t.lockKey, 'instance_mismatch');
        requireThat(![...this.jobs.values()].some(j => j.target === t.raw), 'target_busy');
        task.target = t.raw;
        for (let retry = 0; ; retry++) {
          const claim = await this.evaluate(task, 'claim');
          if (claim.claimed === true) break;
          requireThat(claim.waiting && retry < 5, 'page_changed');
          await this.sleep(300);
        }
      } catch (e) {
        e.progress = { job: name, batches: store.pages, unique: store.total };
        throw e;
      } finally { this.starting.delete(name); }
    } else task.reason = 'limit';
    this.jobs.set(id, task);
    return this.status(id);
  }

  status(id) {
    const t = this.job(id);
    return { task: id, job: t.name, steps: t.steps, batches: t.store.pages, unique: t.store.total,
      added: t.added || 0, reason: t.reason, movement: t.movement, complete: ['single','end'].includes(t.reason) };
  }

  async evaluate(t, op, start, count) {
    const args = JSON.stringify([t.spec, t.slot, op, start, count]);
    const expression = '(' + inPage.toString() + ')(...' + args + ')';
    const r = await this.call('/eval', { target: t.target, isolated: true, expression });
    requireThat(r.isolated === true, 'isolation_required');
    if (r.truncated && op === 'chunk') return { truncated: true };
    requireThat(!r.truncated && r.value, 'bad_page_response');
    requireThat(!r.value.error, r.value.error);
    return r.value;
  }

  async step(id) {
    const t = this.job(id);
    requireThat(!t.busy, 'task_busy');
    if (t.reason !== 'ready') return this.status(id);
    t.busy = true;
    const pull = (...args) => this.evaluate(t, ...args);
    t.added = 0;
    try {
      await this.checkPage(t);
      if (t.steps && !t.stalls) {
        const { before, after, watching } = await pull('advance');
        requireThat(Number.isFinite(before) && Number.isFinite(after) && after >= before, 'list_not_ready');
        t.movement = { before, after };
        await this.sleep(300);
        if (watching) {
          await this.checkPage(t);
          await pull('settle');
        }
      }
      let view, signature, progressed;
      for (let retry = 0; retry < 6; retry++) {
        const candidate = await readBatch(pull);
        await this.sleep(300);
        if (candidate.waiting || !(candidate.total || candidate.end)) continue;
        if (t.movement && candidate.top !== t.movement.after) continue;
        if ((await pull('verify')).stable !== true) continue;
        signature = digest([candidate.top, candidate.height, candidate.rows.map(r => r[t.spec.key])]);
        progressed = candidate.rows.some(row => !t.passKeys.has(row[t.spec.key]));
        // The scrollbar can reach a permanent footer before the final window renders.
        if (!t.steps || progressed || retry === 5) {
          view = candidate;
          break;
        }
      }
      requireThat(view, 'list_not_ready');
      await this.checkPage(t);
      const keys = view.rows.map(row => row[t.spec.key]);
      // A terminal marker cannot prove coverage across two disjoint virtual windows.
      if (t.previousKeys?.size && keys.length && !keys.some(key => t.previousKeys.has(key))) {
        t.steps++;
        t.reason = 'gap_suspected';
        return this.status(id);
      }
      const { added, skippedByLimit } = t.store.append(view.rows);
      t.previousKeys = new Set(keys);
      for (const key of keys) t.passKeys.add(key);
      t.added = added;
      t.steps++;
      t.stalls = t.previous === signature ? t.stalls + 1 : 0;
      t.previous = signature;
      const expected = t.spec.expectedTotal;
      const terminal = t.spec.mode === 'single' || view.end;
      if (skippedByLimit) t.reason = 'limit';
      else if (terminal && expected !== undefined && (t.passKeys.size !== expected || t.store.total !== expected))
        t.reason = 'total_mismatch';
      else if (view.end && t.steps > 1 && !progressed && expected === undefined) t.reason = 'stalled';
      else if (t.spec.mode === 'single') t.reason = 'single';
      else if (view.end) t.reason = 'end';
      else if (t.store.total >= t.spec.limit) t.reason = 'limit';
      else if (t.stalls >= 2) t.reason = 'stalled';
      else if (t.steps >= t.spec.maxSteps) t.reason = 'step_limit';
      return this.status(id);
    } catch (e) {
      t.reason = e.code || 'collection_error';
      throw e;
    } finally { t.busy = false; }
  }

  rows(id, batch, offset = 0) {
    const t = this.job(id);
    requireThat(Number.isInteger(batch) && batch >= 1 && batch <= t.store.pages, 'bad_batch');
    const rows = t.store.read(batch);
    requireThat(Number.isInteger(offset) && offset >= 0 && offset < rows.length, 'bad_offset');
    const part = [];
    let bytes = 0;
    for (const row of rows.slice(offset, offset + 50)) {
      const n = Buffer.byteLength(JSON.stringify(row));
      if (part.length && bytes + n > 32768) break;
      bytes += n;
      part.push(row);
    }
    const next = offset + part.length;
    return { rows: part, next: next < rows.length ? next : null };
  }

  async finish(id) {
    const t = this.job(id);
    requireThat(!t.busy, 'task_busy');
    t.busy = true;
    const result = this.status(id);
    if (t.target && ['human_required','user_in_control','page_changed'].includes(t.reason)) {
      result.closed = false;
      result.preserved = t.reason;
    } else if (t.target) {
      try {
        await this.checkPage(t);
        requireThat((await this.evaluate(t, 'release')).released === true, 'tab_preserved');
        requireThat((await this.call('/close-tab', { target: t.target })).closed === true, 'close_unconfirmed');
        result.closed = true;
      } catch (e) {
        result.closed = false;
        result.cleanupError = e.code || 'tab_preserved';
      }
    }
    this.jobs.delete(id);
    return result;
  }
}

export async function runCollection(cmd, flags, api, io = process) {
  function print(data, code) {
    io.stdout.write(JSON.stringify(data) + '\n');
    return code;
  }
  let tasks;
  try { tasks = new Collection(flags, api); }
  catch (e) {
    if (cmd === 'mcp') throw e; // stdout belongs exclusively to JSON-RPC
    return print({ ok: false, reason: e.code || 'invalid_job' }, 1);
  }
  if (cmd === 'mcp') {
    const { serve } = await import('./collection-mcp.mjs');
    let browser;
    if (flags.browser) {
      requireThat(tasks.pinInstance, 'raw_instance_id_required');
      const { BrowserSession } = await import('./browser-mcp.mjs');
      browser = new BrowserSession(tasks, {uploadDir: flags['upload-dir']});
    }
    await serve(tasks, io.stdin, io.stdout, browser);
    return 0;
  }
  let report, failed = false;
  try {
    report = await tasks.start(flags.job, flags.resume);
    while (report.reason === 'ready') {
      report = await tasks.step(report.task);
      io.stderr.write(JSON.stringify(report) + '\n');
    }
  } catch (e) {
    if (!report) return print({ ...e.progress, ok: false, reason: e.code || 'invalid_job' }, 1);
    failed = true;
  }
  const final = await tasks.finish(report.task);
  const ok = !failed && (final.complete || final.reason === 'limit') && !final.cleanupError;
  return print({ ...final, ok }, ok ? 0 : 1);
}
