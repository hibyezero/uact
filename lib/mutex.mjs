export class MutexError extends Error {
  constructor(code, message, { status = 500, retry = 'safe' } = {}) {
    super(message);
    this.name = 'MutexError';
    this.code = code;
    this.status = status;
    this.retry = retry;
  }
}

export class KeyedMutex {
  constructor({ maxQueue = 16 } = {}) {
    this.maxQueue = maxQueue;
    this.lanes = new Map();
  }

  _getLane(key) {
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { locked: false, queue: [] };
      this.lanes.set(key, lane);
    }
    return lane;
  }

  _release(key, lane) {
    while (lane.queue.length > 0) {
      const next = lane.queue.shift();
      if (next.settled) continue;
      if (next.timer) clearTimeout(next.timer);
      next.settled = true;
      next.resolve();
      return;
    }
    lane.locked = false;
    this.lanes.delete(key);
  }

  async run(key, fn, { deadlineMs = Date.now() + 25_000 } = {}) {
    const lane = this._getLane(key);

    if (lane.locked) {
      if (lane.queue.length >= this.maxQueue) {
        throw new MutexError('busy', `Queue full (${this.maxQueue}) for target ${key}`, {
          status: 429,
          retry: 'safe',
        });
      }
      const waitBudget = deadlineMs - Date.now();
      if (waitBudget <= 0) {
        throw new MutexError('queue_timeout', `Request deadline expired before acquiring lock for ${key}`, {
          status: 504,
          retry: 'safe',
        });
      }
      await new Promise((resolve, reject) => {
        const entry = { resolve, reject, settled: false, timer: null };
        entry.timer = setTimeout(() => {
          if (entry.settled) return;
          entry.settled = true;
          const idx = lane.queue.indexOf(entry);
          if (idx >= 0) lane.queue.splice(idx, 1);
          reject(
            new MutexError('queue_timeout', `Timed out waiting in queue for ${key}`, {
              status: 504,
              retry: 'safe',
            }),
          );
        }, waitBudget);
        lane.queue.push(entry);
      });
    } else {
      lane.locked = true;
    }

    try {
      const remainingMs = () => deadlineMs - Date.now();
      if (remainingMs() <= 0) {
        throw new MutexError('queue_timeout', `Deadline expired upon lock acquisition for ${key}`, {
          status: 504,
          retry: 'safe',
        });
      }
      return await fn({ lockHeld: true, lockKey: key, deadlineMs, remainingMs });
    } finally {
      this._release(key, lane);
    }
  }

  stats() {
    const out = {};
    for (const [k, lane] of this.lanes.entries()) {
      out[k] = { locked: lane.locked, queued: lane.queue.length };
    }
    return out;
  }
}
