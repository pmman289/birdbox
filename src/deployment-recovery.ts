import { setTimeout as wait } from "node:timers/promises";

export type DeploymentRecoveryState = "idle" | "pending" | "failed";

export interface DeploymentRecoveryRunnerOptions {
  pending: boolean;
  recover(): Promise<void>;
  onStateChange?(state: DeploymentRecoveryState): void;
  onFailure?(error: unknown, retryInMs: number): void;
  initialDelayMs?: number;
  maxDelayMs?: number;
  sleep?(delayMs: number, signal: AbortSignal): Promise<void>;
}

export interface DeploymentRecoveryRunner {
  readonly state: DeploymentRecoveryState;
  run(): Promise<void>;
  stop(): void;
}

/** One recovery at a time, both at startup and after an interrupted live deployment. */
export function createDeploymentRecoveryRunner(options: DeploymentRecoveryRunnerOptions): DeploymentRecoveryRunner {
  let currentState: DeploymentRecoveryState = options.pending ? "pending" : "idle";
  const shutdown = new AbortController();
  let running: Promise<void> | null = null;
  const initialDelayMs = Math.max(1, Math.floor(options.initialDelayMs ?? 5_000));
  const maxDelayMs = Math.max(initialDelayMs, Math.floor(options.maxDelayMs ?? 300_000));
  const sleep = options.sleep ?? ((delayMs, signal) => wait(delayMs, undefined, { ref: false, signal }));

  function setState(state: DeploymentRecoveryState): void {
    currentState = state;
    options.onStateChange?.(state);
  }

  async function recover(): Promise<void> {
    let delayMs = initialDelayMs;
    while (!shutdown.signal.aborted) {
      try {
        await options.recover();
        return;
      } catch (error) {
        if (shutdown.signal.aborted) return;
        setState("failed");
        options.onFailure?.(error, delayMs);
        try {
          await sleep(delayMs, shutdown.signal);
        } catch (sleepError) {
          if (!shutdown.signal.aborted) throw sleepError;
          return;
        }
        if (shutdown.signal.aborted) return;
        delayMs = Math.min(delayMs * 2, maxDelayMs);
        setState("pending");
      }
    }
  }

  return {
    get state() { return currentState; },
    run() {
      if (running) return running;
      if (shutdown.signal.aborted) return Promise.resolve();
      running = Promise.resolve().then(recover).then(() => {
        // Publish the idle state only once the next incident can be started.
        running = null;
        if (!shutdown.signal.aborted) setState("idle");
      }, error => {
        running = null;
        throw error;
      });
      setState("pending");
      return running;
    },
    stop() { shutdown.abort(); },
  };
}
