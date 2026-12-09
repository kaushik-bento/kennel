/** Rejection raised when a bounded call does not settle in time. */
export class TimeoutError extends Error {
  constructor(label: string, readonly ms: number) {
    super(`${label} timed out after ${ms}ms`);
    this.name = "TimeoutError";
  }
}

/**
 * Settle with `work`, or reject with a TimeoutError after `ms`. The work keeps
 * running; its late result or rejection is swallowed so it cannot surface as an
 * unhandled rejection. `onTimeout` runs once when the deadline fires.
 */
export function withTimeout<T>(work: Promise<T> | (() => Promise<T>), ms: number, label: string, onTimeout?: () => void): Promise<T> {
  const promise = typeof work === "function" ? Promise.resolve().then(work) : work;
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        onTimeout?.();
      } catch {
        // A cleanup hook must not mask the timeout.
      }
      reject(new TimeoutError(label, ms));
    }, ms);
    promise.then(
      (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Read a positive millisecond value from the environment, or fall back. */
export function envMs(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`invalid ${name}: ${raw}`);
  return value;
}

/** Timeouts for calls into a sandbox, so one stuck sandbox cannot wedge kennel. */
export interface SandboxTimeouts {
  /** Runner RPCs that should answer quickly: deliver, steer, interrupt, close, activity. */
  rpcMs: number;
  /** Runner RPCs that do real work: start, bootstrap, finish. */
  rpcSlowMs: number;
  /** Modal control-plane calls: sandbox create, exec, image/volume/secret lookups. */
  modalMs: number;
}

export const DEFAULT_RPC_TIMEOUT_MS = 45_000;
export const DEFAULT_RPC_SLOW_TIMEOUT_MS = 120_000;
export const DEFAULT_MODAL_TIMEOUT_MS = 60_000;
export const DEFAULT_ACTION_TIMEOUT_MS = 60_000;

export function sandboxTimeoutsFromEnv(env: NodeJS.ProcessEnv = process.env): SandboxTimeouts {
  return {
    rpcMs: envMs("KENNEL_RPC_TIMEOUT_MS", DEFAULT_RPC_TIMEOUT_MS, env),
    rpcSlowMs: envMs("KENNEL_RPC_SLOW_TIMEOUT_MS", DEFAULT_RPC_SLOW_TIMEOUT_MS, env),
    modalMs: envMs("KENNEL_MODAL_TIMEOUT_MS", DEFAULT_MODAL_TIMEOUT_MS, env),
  };
}
