import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { DiscordController } from "../src/discord/controller.ts";
import { recoverDiscordSession, runDiscordSession } from "../src/discord/session.ts";
import { DiscordState } from "../src/discord/state.ts";

void test("Discord session closes cleanly or requires explicit recovery on an idle executor failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-discord-session-"));
  try {
    const alreadyStopped = new AbortController();
    alreadyStopped.abort();
    await assert.rejects(
      runDiscordSession({
        state: DiscordState.open(dir, "200:100"),
        transport: {
          newestId: () => Promise.resolve("10"),
          messagesAfter: () => Promise.resolve([]),
          say: () => Promise.resolve(),
        },
        startExecutor: () => {
          throw new Error("unexpected executor");
        },
        signal: alreadyStopped.signal,
        pollIntervalMs: 10,
      }),
      /already stopped/u,
    );
    const released = DiscordState.open(dir, "200:100");
    released.close();
    const abort = new AbortController();
    const sent: string[] = [];
    let shutdown = false;
    await runDiscordSession({
      state: DiscordState.open(dir, "200:100"),
      transport: {
        newestId: () => Promise.resolve("10"),
        messagesAfter: () => Promise.resolve([{ id: "11", text: "hello" }]),
        say: (text) => {
          sent.push(text);
          abort.abort();
          return Promise.resolve();
        },
      },
      startExecutor: () => ({
        failure: Promise.race<Error>([]),
        prompt: (text) => Promise.resolve(`reply ${text}`),
        shutdown: () => {
          shutdown = true;
          return Promise.resolve();
        },
      }),
      signal: abort.signal,
      pollIntervalMs: 10,
    });
    assert.deepEqual(sent, ["reply hello"]);
    assert.equal(shutdown, true);
    const clean = DiscordState.open(dir, "200:100");
    assert.deepEqual(clean.read(), { cursor: "11", inFlight: null, sessionActive: false });
    clean.close();

    let fail: ((error: Error) => void) | undefined;
    await assert.rejects(
      runDiscordSession({
        state: DiscordState.open(dir, "200:100"),
        transport: {
          newestId: () => Promise.reject(new Error("unexpected initialization")),
          messagesAfter: () => {
            setTimeout(() => fail?.(new Error("Pi exited while idle")), 0);
            return Promise.resolve([]);
          },
          say: () => Promise.reject(new Error("unexpected reply")),
        },
        startExecutor: () => ({
          failure: new Promise((resolve) => {
            fail = resolve;
          }),
          prompt: () => Promise.reject(new Error("unexpected prompt")),
          shutdown: () => Promise.resolve(),
        }),
        signal: new AbortController().signal,
        pollIntervalMs: 10_000,
      }),
      /Pi exited while idle/u,
    );
    const recovery = DiscordState.open(dir, "200:100");
    assert.deepEqual(recovery.read(), { cursor: "11", inFlight: null, sessionActive: true });
    assert.throws(() => {
      recoverDiscordSession(recovery, { inFlight: "11", sessionActive: true });
    });
    recovery.close();
    const cli = new URL("../src/bin.ts", import.meta.url).pathname;
    const common = [cli, "discord-state", "inspect", "--state", dir, "--scope", "200:100"];
    const inspection = spawnSync(process.execPath, common, { encoding: "utf8" });
    assert.equal(inspection.status, 0, inspection.stderr);
    assert.match(inspection.stdout, /sessionActive: true/u);
    const args = [cli, "discord-state", "recover", "--state", dir, "--scope", "200:100"];
    const wrong = spawnSync(
      process.execPath,
      [...args, "--in-flight", "11", "--session-active", "yes", "--checked-orphans"],
      { encoding: "utf8" },
    );
    assert.notEqual(wrong.status, 0);
    const cleared = spawnSync(
      process.execPath,
      [...args, "--in-flight", "none", "--session-active", "yes", "--checked-orphans"],
      { encoding: "utf8" },
    );
    assert.equal(cleared.status, 0, cleared.stderr);
    assert.match(cleared.stdout, /sessionActive: false/u);

    const stopping = new AbortController();
    await assert.rejects(
      runDiscordSession({
        state: DiscordState.open(dir, "200:100"),
        transport: {
          newestId: () => Promise.reject(new Error("unexpected initialization")),
          messagesAfter: () => {
            stopping.abort();
            return Promise.resolve([]);
          },
          say: () => Promise.reject(new Error("unexpected reply")),
        },
        startExecutor: () => ({
          failure: Promise.race<Error>([]),
          prompt: () => Promise.reject(new Error("unexpected prompt")),
          shutdown: () => Promise.resolve(),
        }),
        signal: stopping.signal,
        pollIntervalMs: 10,
      }),
      /controller is stopped/u,
    );
    const interrupted = DiscordState.open(dir, "200:100");
    assert.deepEqual(interrupted.read(), { cursor: "11", inFlight: null, sessionActive: true });
    interrupted.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("Discord controller retains ownership and requires recovery after a crashed turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-discord-"));
  const sideEffect = join(dir, "orphan-finished");
  try {
    const initial = DiscordState.open(dir, "200:100");
    initial.beginSession();
    const initialized = new DiscordController(
      initial,
      {
        newestId: () => Promise.resolve("10"),
        messagesAfter: (after) => {
          assert.equal(after, "10");
          return Promise.resolve([]);
        },
        say: () => Promise.reject(new Error("unexpected reply")),
      },
      () => Promise.reject(new Error("unexpected prompt")),
    );
    await initialized.poll();
    let releaseHistory: ((messages: { id: string; text: string }[]) => void) | undefined;
    const stopping = new DiscordController(
      initial,
      {
        newestId: () => Promise.resolve("10"),
        messagesAfter: () =>
          new Promise((resolve) => {
            releaseHistory = resolve;
          }),
        say: () => Promise.reject(new Error("unexpected reply")),
      },
      () => Promise.reject(new Error("unexpected prompt")),
    );
    const pending = stopping.poll();
    await sleep(0);
    stopping.stop();
    assert.ok(releaseHistory !== undefined);
    releaseHistory([{ id: "11", text: "must not run" }]);
    await assert.rejects(pending, /controller is stopped/u);
    assert.deepEqual(initial.read(), { cursor: "10", inFlight: null, sessionActive: true });
    initial.finishSession();
    initial.close();

    const controllerUrl = new URL("../src/discord/controller.ts", import.meta.url).href;
    const stateUrl = new URL("../src/discord/state.ts", import.meta.url).href;
    const orphan = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(sideEffect)}, 'done'), 800)`;
    const program = `
      import { spawn } from 'node:child_process';
      import { DiscordState } from ${JSON.stringify(stateUrl)};
      import { DiscordController } from ${JSON.stringify(controllerUrl)};
      const state = DiscordState.open(${JSON.stringify(dir)}, '200:100');
      state.beginSession();
      const controller = new DiscordController(state, {
        newestId: async () => '10',
        messagesAfter: async () => [{id: '11', text: 'run'}],
        say: async () => {},
      }, async () => {
        spawn(process.execPath, ['-e', ${JSON.stringify(orphan)}], {stdio: 'ignore'}).unref();
        process.stdout.write('ready\\n');
        setInterval(() => {}, 1000);
        return new Promise(() => {});
      });
      await controller.poll();
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exit = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => {
        resolve();
      });
    });
    try {
      await Promise.race([
        new Promise<void>((resolve) => {
          child.stdout.once("data", () => {
            resolve();
          });
        }),
        exit.then(() => {
          throw new Error("child exited before starting its turn");
        }),
        sleep(5000, undefined, { ref: false }).then(() => {
          throw new Error("child did not start its turn");
        }),
      ]);
      assert.throws(() => DiscordState.open(dir, "200:100"));
    } finally {
      child.kill("SIGKILL");
      await exit;
    }

    const recovered = DiscordState.open(dir, "200:100");
    try {
      assert.deepEqual(recovered.read(), { cursor: "11", inFlight: "11", sessionActive: true });
      const attempted: string[] = [];
      const transport = {
        newestId: () => Promise.reject(new Error("unexpected initialization")),
        messagesAfter: (after: string) => {
          attempted.push(after);
          return Promise.resolve([{ id: "12", text: "next" }]);
        },
        say: (text: string) => {
          attempted.push(text);
          return Promise.resolve();
        },
      };
      const blocked = new DiscordController(recovered, transport, () => Promise.resolve("reply"));
      await assert.rejects(blocked.poll(), /manual recovery/u);
      assert.deepEqual(attempted, []);
      for (let i = 0; i < 50 && !existsSync(sideEffect); i++) await sleep(100);
      assert.ok(existsSync(sideEffect), "the orphan can outlive its bridge owner");
      recovered.recover("11");
      recovered.beginSession();
      const resumed = new DiscordController(recovered, transport, (text) => {
        assert.equal(text, "next");
        return Promise.resolve("reply");
      });
      await resumed.poll();
      assert.deepEqual(attempted, ["11", "reply"]);
      assert.deepEqual(recovered.read(), { cursor: "12", inFlight: null, sessionActive: true });
      let rejectTurn: ((error: Error) => void) | undefined;
      const failing = new DiscordController(
        recovered,
        {
          ...transport,
          messagesAfter: () => Promise.resolve([{ id: "13", text: "fail" }]),
        },
        () =>
          new Promise<string>((_resolve, reject) => {
            rejectTurn = reject;
          }),
      );
      const turn = failing.poll();
      await sleep(0);
      await assert.rejects(failing.poll(), /not available/u);
      assert.ok(rejectTurn !== undefined);
      rejectTurn(new Error("ambiguous Pi exit"));
      await assert.rejects(turn, /ambiguous Pi exit/u);
      assert.deepEqual(recovered.read(), { cursor: "13", inFlight: "13", sessionActive: true });
      await assert.rejects(failing.poll(), /not available/u);
    } finally {
      recovered.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
