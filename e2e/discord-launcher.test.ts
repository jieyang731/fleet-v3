import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { launchDiscordBridge, startPiBridgeExecutor } from "../src/discord/launcher.ts";
import { DiscordState } from "../src/discord/state.ts";

void test("Discord launcher isolates configuration from a child and runs one authorized turn", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "fleet-discord-launcher-"));
  const configPath = join(directory, "bridge.env");
  writeFileSync(
    configPath,
    "BRIDGE_BOT_TOKEN=test-secret\nBRIDGE_CHANNEL_ID=100\nBRIDGE_GUILD_ID=200\nBRIDGE_ALLOWED_USER_IDS=300\n",
    { mode: 0o600 },
  );
  let abort = new AbortController();
  let message = "hello";
  let stopAfterSend = true;
  let sent: unknown;
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bot test-secret");
    response.setHeader("Content-Type", "application/json");
    const staticResponses: Record<string, unknown> = {
      "/guilds/200": { id: "200", owner_id: "300" },
      "/users/@me": { id: "400", bot: true },
      "/guilds/200/roles": [{ id: "200", permissions: "0" }],
      "/guilds/200/members/400": { user: { id: "400" }, roles: [] },
      "/channels/100": {
        id: "100",
        guild_id: "200",
        type: 0,
        permission_overwrites: [
          { id: "200", type: 0, allow: "0", deny: "1024" },
          { id: "400", type: 1, allow: "68608", deny: "0" },
        ],
      },
      "/channels/100/messages?limit=1": [{ id: "10", channel_id: "100" }],
      "/channels/100/messages?after=10&limit=10": [
        { id: "11", channel_id: "100", type: 0, author: { id: "999" }, content: "ignored" },
        { id: "12", channel_id: "100", type: 0, author: { id: "300" }, content: message },
      ],
    };
    if (request.method === "POST" && request.url === "/channels/100/messages") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        sent = JSON.parse(body) as unknown;
        response.end(JSON.stringify({ id: "13", channel_id: "100" }));
        if (message === "idle exit") writeFileSync(join(directory, "exit"), "");
        if (stopAfterSend)
          setTimeout(() => {
            abort.abort();
          }, 10);
      });
    } else if (request.url !== undefined && request.url in staticResponses) {
      response.end(JSON.stringify(staticResponses[request.url]));
    } else {
      response.writeHead(404).end("{}");
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const originalFetch = globalThis.fetch;
    context.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
      const url = new URL(input);
      assert.equal(url.origin, "https://discord.com");
      return originalFetch(
        `http://127.0.0.1:${String(address.port)}${url.pathname.slice("/api/v10".length)}${url.search}`,
        init,
      );
    });
    await launchDiscordBridge({
      configPath,
      stateDirectory: join(directory, "state"),
      cwd: directory,
      boardUrl: "http://127.0.0.1:4100",
      signal: abort.signal,
      pollIntervalMs: 100,
      environment: {
        PATH: process.env.PATH,
        BRIDGE_BOT_TOKEN: "test-secret",
        OTHER_SECRET: "prefix-test-secret",
        FLEET_CLAIM_EPOCH: "3",
      },
      startExecutor: ({ cwd, env }) => {
        const program = `const readline = require('node:readline');
          readline.createInterface({input: process.stdin}).on('line', line => {
            const leaks = Object.values(process.env).some(value => value.includes('test-secret'));
            process.stdout.write(line + ':' + process.env.FLEET_MATE + ':' + leaks + '\\n');
          });`;
        const child = spawn(process.execPath, ["-e", program], { cwd, env, stdio: "pipe" });
        child.stderr.resume();
        const lines = createInterface({ input: child.stdout });
        let expected = false;
        let fail!: (error: Error) => void;
        const failure = new Promise<Error>((resolve) => {
          fail = resolve;
        });
        const exited = new Promise<void>((resolve) => {
          child.on("error", fail);
          child.on("exit", () => {
            if (!expected) fail(new Error("child exited"));
            resolve();
          });
        });
        return {
          failure,
          prompt: (text: string) =>
            new Promise<string>((resolve) => {
              lines.once("line", (line) => {
                resolve(line);
              });
              child.stdin.write(`${text}\n`);
            }),
          shutdown: async () => {
            expected = true;
            child.stdin.end();
            await exited;
          },
        };
      },
    });
    assert.deepEqual(sent, { content: "hello:1stmate:false", allowed_mentions: { parse: [] } });
    const state = DiscordState.open(join(directory, "state"), "200:100");
    assert.deepEqual(state.read(), { cursor: "12", inFlight: null, sessionActive: false });
    state.close();

    abort = new AbortController();
    sent = undefined;
    const workerToken = process.env.FLEET_CLAIM_TOKEN;
    delete process.env.FLEET_CLAIM_TOKEN;
    try {
      await launchDiscordBridge({
        configPath,
        stateDirectory: join(directory, "rpc-state"),
        cwd: directory,
        boardUrl: "http://127.0.0.1:4100",
        signal: abort.signal,
        pollIntervalMs: 100,
        environment: { PATH: process.env.PATH, BRIDGE_BOT_TOKEN: "test-secret" },
        startExecutor: (options) =>
          startPiBridgeExecutor({
            ...options,
            executable: fileURLToPath(new URL("pi-turn-child.txt", import.meta.url)),
          }),
      });
      assert.deepEqual(sent, { content: "reply:hello", allowed_mentions: { parse: [] } });
      stopAfterSend = false;
      for (const scenario of ["idle exit", "exit", "test-secret"]) {
        message = scenario;
        sent = undefined;
        const stateDirectory = join(directory, `state-${scenario}`);
        await assert.rejects(
          launchDiscordBridge({
            configPath,
            stateDirectory,
            cwd: directory,
            boardUrl: "http://127.0.0.1:4100",
            signal: new AbortController().signal,
            pollIntervalMs: 10_000,
            environment: { PATH: process.env.PATH },
            startExecutor: (options) =>
              startPiBridgeExecutor({
                ...options,
                executable: fileURLToPath(new URL("pi-turn-child.txt", import.meta.url)),
              }),
          }),
          scenario === "test-secret" ? /reply contains the bot token/u : /Pi exited/u,
        );
        const failed = DiscordState.open(stateDirectory, "200:100");
        assert.deepEqual(failed.read(), {
          cursor: "12",
          inFlight: scenario === "exit" ? "12" : null,
          sessionActive: true,
        });
        failed.close();
        if (scenario === "idle exit")
          assert.deepEqual(sent, { content: "reply:idle exit", allowed_mentions: { parse: [] } });
        else assert.equal(sent, undefined);
      }
    } finally {
      if (workerToken !== undefined) process.env.FLEET_CLAIM_TOKEN = workerToken;
    }
    assert.equal(message, "test-secret");
    const rpcState = DiscordState.open(join(directory, "rpc-state"), "200:100");
    assert.deepEqual(rpcState.read(), { cursor: "12", inFlight: null, sessionActive: false });
    rpcState.close();
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    rmSync(directory, { recursive: true, force: true });
  }
});
