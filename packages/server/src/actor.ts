import { DEFAULT_ACTION_TIMEOUT_MS, TimeoutError } from "./timeout.js";

export interface ActorOptions {
  /** A task running longer than this is failed and the queue moves on. */
  actionTimeoutMs?: number;
  log?: (line: string) => void;
}

export interface ActorStats {
  depth: number;
  runningAction: string | null;
  runningForMs: number;
  oldestQueuedMs: number;
}

interface Entry {
  label: string;
  enqueuedAt: number;
  execute: () => Promise<unknown>;
  settle: (outcome: { ok: true; value: unknown } | { ok: false; error: unknown }) => void;
}

/**
 * Serializes session mutations. Tasks should only touch the database and
 * in-memory state; sandbox I/O belongs outside the actor. As a backstop, a
 * watchdog fails any task that runs longer than `actionTimeoutMs` and moves on
 * to the next one without waiting for it. The stuck task keeps running in the
 * background and its late result is ignored.
 */
export class Actor {
  private queue: Entry[] = [];
  private draining = false;
  private current: { label: string; startedAt: number } | null = null;
  private readonly actionTimeoutMs: number;
  private readonly log: (line: string) => void;

  constructor(options: ActorOptions = {}) {
    this.actionTimeoutMs = options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    this.log = options.log ?? ((line) => console.log(line));
  }

  run<T>(task: () => Promise<T> | T, label = "action"): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        label,
        enqueuedAt: Date.now(),
        execute: () => Promise.resolve().then(task),
        settle: (outcome) => (outcome.ok ? resolve(outcome.value as T) : reject(outcome.error)),
      });
      void this.drain();
    });
  }

  stats(now = Date.now()): ActorStats {
    const oldest = this.queue[0];
    return {
      depth: this.queue.length,
      runningAction: this.current?.label ?? null,
      runningForMs: this.current ? now - this.current.startedAt : 0,
      oldestQueuedMs: oldest ? now - oldest.enqueuedAt : 0,
    };
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const entry = this.queue.shift();
        if (entry) await this.runOne(entry);
      }
    } finally {
      this.current = null;
      this.draining = false;
      if (this.queue.length > 0) void this.drain();
    }
  }

  private runOne(entry: Entry): Promise<void> {
    const startedAt = Date.now();
    this.current = { label: entry.label, startedAt };
    this.log(`[kennel] action start ${entry.label}`);
    return new Promise<void>((done) => {
      let finished = false;
      const finish = (result: "ok" | "error" | "timeout", outcome: Parameters<Entry["settle"]>[0]) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.current = null;
        this.log(`[kennel] action end ${entry.label} ${Date.now() - startedAt}ms ${result}`);
        entry.settle(outcome);
        done();
      };
      const timer = setTimeout(() => {
        this.log(`[kennel] actor action '${entry.label}' exceeded ${this.actionTimeoutMs}ms, failing it`);
        finish("timeout", { ok: false, error: new TimeoutError(`actor action '${entry.label}'`, this.actionTimeoutMs) });
      }, this.actionTimeoutMs);
      // Late results of a timed-out task land here and are dropped, never unhandled.
      entry.execute().then(
        (value) => finish("ok", { ok: true, value }),
        (error: unknown) => finish("error", { ok: false, error }),
      );
    });
  }
}
