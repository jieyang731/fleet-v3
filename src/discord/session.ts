import { setTimeout as sleep } from "node:timers/promises";
import { DiscordController } from "./controller.ts";
import type { DiscordState } from "./state.ts";
import type { DiscordMessage } from "./transport.ts";

export interface BridgeExecutor {
  readonly failure: Promise<Error>;
  readonly prompt: (text: string) => Promise<string>;
  readonly shutdown: () => Promise<void>;
}

export interface BridgeTransport {
  readonly newestId: () => Promise<string>;
  readonly messagesAfter: (cursor: string) => Promise<DiscordMessage[]>;
  readonly say: (text: string) => Promise<void>;
}

export async function runDiscordSession(options: {
  readonly state: DiscordState;
  readonly transport: BridgeTransport;
  readonly startExecutor: () => BridgeExecutor;
  readonly signal: AbortSignal;
  readonly pollIntervalMs: number;
}): Promise<void> {
  try {
    if (!Number.isSafeInteger(options.pollIntervalMs) || options.pollIntervalMs < 1)
      throw new Error("Discord poll interval must be a positive integer");
    if (options.signal.aborted) throw new Error("Discord session was already stopped");
    options.state.beginSession();
  } catch (error) {
    options.state.close();
    throw error;
  }
  let executor: BridgeExecutor | undefined;
  let controller: DiscordController | undefined;
  let pending: Promise<void> | undefined;
  let failed = false;
  let unexpected: Error | undefined;
  const stop = () => controller?.stop();
  options.signal.addEventListener("abort", stop);
  try {
    executor = options.startExecutor();
    const activeExecutor = executor;
    const failure = activeExecutor.failure.then((error) => {
      unexpected = error;
      throw error;
    });
    void failure.catch(() => undefined);
    controller = new DiscordController(options.state, options.transport, (text) =>
      activeExecutor.prompt(text),
    );
    if (options.signal.aborted) controller.stop();
    while (!options.signal.aborted) {
      pending = controller.poll();
      await Promise.race([pending, failure]);
      pending = undefined;
      if (!options.signal.aborted) {
        const cancelDelay = new AbortController();
        const delay = sleep(options.pollIntervalMs, undefined, {
          signal: AbortSignal.any([options.signal, cancelDelay.signal]),
        }).catch((error: unknown) => {
          if (!options.signal.aborted && !cancelDelay.signal.aborted) throw error;
        });
        try {
          await Promise.race([delay, failure]);
        } finally {
          cancelDelay.abort();
        }
      }
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    options.signal.removeEventListener("abort", stop);
    controller?.stop();
    try {
      if (executor !== undefined) await executor.shutdown();
      if (pending !== undefined) await pending.catch(() => undefined);
      if (!failed && unexpected === undefined) options.state.finishSession();
    } finally {
      options.state.close();
    }
  }
}

export function recoverDiscordSession(
  state: DiscordState,
  expected: { readonly inFlight: string | null; readonly sessionActive: boolean },
): void {
  const current = state.read();
  if (current.inFlight !== expected.inFlight || current.sessionActive !== expected.sessionActive)
    throw new Error("Discord recovery state does not match the operator confirmation");
  state.recover(current.inFlight);
}
