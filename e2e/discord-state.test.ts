import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { test } from "node:test";

const script = `
import { DiscordState } from ${JSON.stringify(new URL("../src/discord/state.ts", import.meta.url).href)};
const [directory, scope, action, value] = process.argv.slice(1);
const state = DiscordState.open(directory, scope);
if (action === "initialize") state.initialize(value);
if (action === "ignore") state.advance(value, false);
if (action === "prompt") state.advance(value, true);
if (action === "prompt-complete") {
  state.advance(value, true);
  state.complete(value);
}
if (action === "complete") state.complete(value);
if (action === "recover") state.recover(value);
if (action === "prompt-hold") state.advance(value, true);
console.log(JSON.stringify(state.read()));
if (action === "prompt-hold") setInterval(() => {}, 1000);
else state.close();
`;

void test("Discord state excludes concurrent processes and requires manual recovery after crashes", async () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-discord-state-"));
  const dir = join(root, "bridge");
  const alias = join(root, "alias");
  const run = (action: string, value = "", scope = "guild/channel", directory = dir) => {
    const result = spawnSync(
      process.execPath,
      ["--no-warnings", "--input-type=module", "-e", script, directory, scope, action, value],
      { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" },
    );
    if (result.error) throw result.error;
    return result;
  };
  const succeeds = (action: string, value = "") => {
    const result = run(action, value);
    assert.equal(result.status, 0, result.stderr);
    const state: unknown = JSON.parse(result.stdout);
    return state;
  };
  const fails = (
    action: string,
    value: string,
    expected: RegExp,
    scope = "guild/channel",
    directory = dir,
  ) => {
    const result = run(action, value, scope, directory);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
  };
  let holder: ReturnType<typeof spawn> | undefined;
  try {
    assert.deepEqual(succeeds("read"), { cursor: null, inFlight: null });
    fails("prompt", "1", /not initialized/u);
    assert.deepEqual(succeeds("initialize", "10"), { cursor: "10", inFlight: null });
    fails("initialize", "20", /already initialized/u);
    fails("read", "", /different scope/u, "other");
    fails("ignore", "10", /must advance/u);
    fails("ignore", "18446744073709551616", /too_big|Invalid/u);
    assert.deepEqual(succeeds("ignore", "11"), { cursor: "11", inFlight: null });
    symlinkSync(dir, alias);
    holder = spawn(
      process.execPath,
      [
        "--no-warnings",
        "--input-type=module",
        "-e",
        script,
        dir,
        "guild/channel",
        "prompt-hold",
        "12",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.ok(holder.stdout);
    const chunks: unknown[] = await once(holder.stdout, "data", {
      signal: AbortSignal.timeout(5000),
    });
    const chunk = chunks[0];
    assert.ok(Buffer.isBuffer(chunk));
    assert.deepEqual(JSON.parse(chunk.toString()), { cursor: "12", inFlight: "12" });
    fails("read", "", /locked/u, "guild/channel", alias);
    holder.kill("SIGKILL");
    await once(holder, "exit");
    holder = undefined;
    assert.deepEqual(succeeds("read"), { cursor: "12", inFlight: "12" });
    fails("prompt", "13", /manual recovery/u);
    fails("complete", "12", /did not start/u);
    fails("recover", "11", /does not match/u);
    assert.deepEqual(succeeds("recover", "12"), { cursor: "12", inFlight: null });
    assert.deepEqual(succeeds("prompt", "13"), { cursor: "13", inFlight: "13" });
    fails("ignore", "14", /manual recovery/u);
    assert.deepEqual(succeeds("recover", "13"), { cursor: "13", inFlight: null });
    assert.deepEqual(succeeds("prompt-complete", "14"), { cursor: "14", inFlight: null });
    assert.deepEqual(succeeds("read"), { cursor: "14", inFlight: null });
  } finally {
    if (holder !== undefined && holder.exitCode === null && holder.signalCode === null) {
      holder.kill("SIGKILL");
      await once(holder, "exit");
    }
    rmSync(root, { recursive: true, force: true });
  }
});
