import { readDiscordConfig } from "./config.ts";
import { PiTurnExecutor } from "./pi-turn.ts";
import { runDiscordSession, type BridgeExecutor, type BridgeTransport } from "./session.ts";
import { DiscordState } from "./state.ts";
import { DiscordTransport, type DiscordConfig } from "./transport.ts";

export function startPiBridgeExecutor(options: {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly executable?: string;
}): BridgeExecutor {
  const executor = new PiTurnExecutor(options);
  return {
    failure: executor.failed,
    prompt: (text) => executor.prompt(text),
    shutdown: async () => {
      const result = await executor.close();
      if (!result.expected) throw result.error;
    },
  };
}

export async function launchDiscordBridge(options: {
  readonly configPath: string;
  readonly stateDirectory: string;
  readonly cwd: string;
  readonly boardUrl: string;
  readonly signal: AbortSignal;
  readonly pollIntervalMs: number;
  readonly environment: NodeJS.ProcessEnv;
  readonly startExecutor: (options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
  }) => BridgeExecutor;
  readonly createTransport?: (config: DiscordConfig) => BridgeTransport;
}): Promise<void> {
  if (options.environment.FLEET_CLAIM_TOKEN !== undefined)
    throw new Error("Discord bridge cannot run as a Fleet worker");
  if (!URL.canParse(options.boardUrl)) throw new Error("Discord bridge requires a valid board URL");
  const boardUrl = new URL(options.boardUrl);
  if (!["http:", "https:"].includes(boardUrl.protocol) || boardUrl.username || boardUrl.password)
    throw new Error("Discord bridge requires an HTTP board URL without credentials");
  const config = readDiscordConfig(options.configPath);
  const transport = options.createTransport?.(config) ?? new DiscordTransport(config);
  const env = Object.fromEntries(
    Object.entries(options.environment).filter(
      ([name, value]) =>
        !name.startsWith("BRIDGE_") &&
        name !== "FLEET_CLAIM_EPOCH" &&
        (value === undefined || !value.includes(config.token)),
    ),
  );
  env.FLEET_MATE = "1stmate";
  env.BOARD_URL = options.boardUrl;
  const state = DiscordState.open(options.stateDirectory, `${config.guild}:${config.channel}`);
  await runDiscordSession({
    state,
    transport,
    startExecutor: () => options.startExecutor({ cwd: options.cwd, env }),
    signal: options.signal,
    pollIntervalMs: options.pollIntervalMs,
  });
}
