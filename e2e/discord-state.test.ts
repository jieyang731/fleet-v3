import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { test } from "node:test";

const script = `
import { DiscordState } from ${JSON.stringify(new URL("../src/discord/state.ts", import.meta.url).href)};
const [directory, scope, action, value] = process.argv.slice(1);
const state = DiscordState.open(directory, scope);
let started = false;
try {
  if (["ignore", "prompt", "prompt-complete", "prompt-hold", "idle-hold", "session-leave", "finish-inflight", "recover-running"].includes(action)) {
    state.beginSession();
    started = true;
  }
  if (action === "initialize") state.initialize(value);
  if (action === "ignore" || action === "advance-no-session") state.advance(value, false);
  if (["prompt", "prompt-complete", "prompt-hold", "finish-inflight"].includes(action)) state.advance(value, true);
  if (action === "prompt-complete") state.complete(value);
  if (action === "complete") state.complete(value);
  if (action === "recover") state.recover(value);
  if (action === "recover-session" || action === "recover-running") state.recoverSession();
  if (action === "finish" || action === "finish-inflight") state.finishSession();
  if (action === "idle-hold" || action === "prompt-hold") {
    console.log(JSON.stringify(state.read()));
    setInterval(() => {}, 1000);
  } else {
    if (started && action !== "session-leave" && state.read().inFlight === null) {
      state.finishSession();
      started = false;
    }
    console.log(JSON.stringify(state.read()));
    state.close();
  }
} catch (error) {
  if (started && state.read().inFlight === null) state.finishSession();
  state.close();
  throw error;
}
`;

void test("Discord state excludes concurrent owners and requires recovery after idle and in-flight crashes", async () => {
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
  const crash = async (action: string, value: string, expected: object) => {
    holder = spawn(
      process.execPath,
      ["--no-warnings", "--input-type=module", "-e", script, dir, "guild/channel", action, value],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.ok(holder.stdout);
    const chunks: unknown[] = await once(holder.stdout, "data", {
      signal: AbortSignal.timeout(5000),
    });
    const chunk = chunks[0];
    assert.ok(Buffer.isBuffer(chunk));
    assert.deepEqual(JSON.parse(chunk.toString()), expected);
    fails("read", "", /locked/u, "guild/channel", alias);
    holder.kill("SIGKILL");
    await once(holder, "exit");
    holder = undefined;
  };
  try {
    assert.deepEqual(succeeds("read"), { cursor: null, inFlight: null, sessionActive: false });
    fails("prompt", "1", /not initialized/u);
    assert.deepEqual(succeeds("initialize", "10"), {
      cursor: "10",
      inFlight: null,
      sessionActive: false,
    });
    fails("initialize", "20", /already initialized/u);
    fails("read", "", /different scope/u, "other");
    fails("advance-no-session", "11", /session is not started/u);
    fails("finish", "", /not started by this owner/u);
    fails("recover-session", "", /no session/u);
    fails("recover-running", "", /running bridge session/u);
    fails("ignore", "10", /must advance/u);
    fails("ignore", "18446744073709551616", /too_big|Invalid/u);
    assert.deepEqual(succeeds("ignore", "11"), {
      cursor: "11",
      inFlight: null,
      sessionActive: false,
    });
    symlinkSync(dir, alias);

    await crash("idle-hold", "", { cursor: "11", inFlight: null, sessionActive: true });
    assert.deepEqual(succeeds("read"), { cursor: "11", inFlight: null, sessionActive: true });
    fails("ignore", "12", /manual recovery/u);
    fails("finish", "", /not started by this owner/u);
    assert.deepEqual(succeeds("recover-session"), {
      cursor: "11",
      inFlight: null,
      sessionActive: false,
    });
    assert.deepEqual(succeeds("session-leave"), {
      cursor: "11",
      inFlight: null,
      sessionActive: true,
    });
    fails("ignore", "12", /manual recovery/u);
    succeeds("recover-session");

    await crash("prompt-hold", "12", { cursor: "12", inFlight: "12", sessionActive: true });
    assert.deepEqual(succeeds("read"), { cursor: "12", inFlight: "12", sessionActive: true });
    fails("prompt", "13", /manual recovery/u);
    fails("complete", "12", /did not start/u);
    fails("recover", "11", /does not match/u);
    assert.deepEqual(succeeds("recover-session"), {
      cursor: "12",
      inFlight: "12",
      sessionActive: false,
    });
    fails("ignore", "13", /manual recovery/u);
    assert.deepEqual(succeeds("recover", "12"), {
      cursor: "12",
      inFlight: null,
      sessionActive: false,
    });
    fails("finish-inflight", "13", /in-flight message/u);
    assert.deepEqual(succeeds("read"), { cursor: "13", inFlight: "13", sessionActive: true });
    succeeds("recover", "13");
    succeeds("recover-session");
    assert.deepEqual(succeeds("prompt-complete", "14"), {
      cursor: "14",
      inFlight: null,
      sessionActive: false,
    });
    assert.deepEqual(succeeds("read"), { cursor: "14", inFlight: null, sessionActive: false });

    const legacy = join(root, "legacy");
    mkdirSync(legacy);
    const db = new DatabaseSync(join(legacy, "state.sqlite"));
    db.exec(`CREATE TABLE bridge_state (singleton INTEGER PRIMARY KEY, scope TEXT NOT NULL, cursor TEXT, in_flight TEXT);
      INSERT INTO bridge_state VALUES (1, 'guild/channel', '22', '22');`);
    db.close();
    const legacyRead = run("read", "", "guild/channel", legacy);
    assert.equal(legacyRead.status, 0, legacyRead.stderr);
    assert.deepEqual(JSON.parse(legacyRead.stdout), {
      cursor: "22",
      inFlight: "22",
      sessionActive: false,
    });
    fails("ignore", "23", /manual recovery/u, "guild/channel", legacy);
  } finally {
    if (holder !== undefined && holder.exitCode === null && holder.signalCode === null) {
      holder.kill("SIGKILL");
      await once(holder, "exit");
    }
    rmSync(root, { recursive: true, force: true });
  }
});
