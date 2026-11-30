import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { launchDiscordBridge, startPiBridgeExecutor } from "../src/discord/launcher.ts";
import { DiscordState } from "../src/discord/state.ts";

void test("a real wake-free Pi child stays idle and exits before its session marker clears", async (context) => {
  const which = spawnSync("which", ["pi"], { encoding: "utf8" });
  if (which.status !== 0) {
    context.skip("pi executable unavailable");
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "fleet-discord-pi-"));
  const configPath = join(directory, "bridge.env");
  writeFileSync(
    configPath,
    "BRIDGE_BOT_TOKEN=test-secret\nBRIDGE_CHANNEL_ID=100\nBRIDGE_GUILD_ID=200\nBRIDGE_ALLOWED_USER_IDS=300\n",
    { mode: 0o600 },
  );
  const abort = new AbortController();
  const workerToken = process.env.FLEET_CLAIM_TOKEN;
  delete process.env.FLEET_CLAIM_TOKEN;
  try {
    await launchDiscordBridge({
      configPath,
      stateDirectory: join(directory, "state"),
      cwd: directory,
      boardUrl: "http://127.0.0.1:1",
      signal: abort.signal,
      pollIntervalMs: 10_000,
      environment: { PATH: process.env.PATH, HOME: directory },
      createTransport: () => ({
        newestId: () => Promise.resolve("10"),
        messagesAfter: () => {
          setTimeout(() => {
            abort.abort();
          }, 1500);
          return Promise.resolve([]);
        },
        say: () => Promise.reject(new Error("unexpected reply")),
      }),
      startExecutor: (options) =>
        startPiBridgeExecutor({ ...options, executable: which.stdout.trim() }),
    });
    const state = DiscordState.open(join(directory, "state"), "200:100");
    assert.deepEqual(state.read(), { cursor: "10", inFlight: null, sessionActive: false });
    state.close();
  } finally {
    if (workerToken !== undefined) process.env.FLEET_CLAIM_TOKEN = workerToken;
    rmSync(directory, { recursive: true, force: true });
  }
});
