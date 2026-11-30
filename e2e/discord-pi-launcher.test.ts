import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { launchDiscordBridge, startPiBridgeExecutor } from "../src/discord/launcher.ts";
import { DiscordState } from "../src/discord/state.ts";

function modelChunk(delta: object, finishReason: string | null): string {
  return `data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 1, model: "local-model", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
}

void test("real Pi prompts via fake Discord and a local model, with fail-closed recovery", async (context) => {
  const which = spawnSync("which", ["pi"], { encoding: "utf8" });
  if (which.status !== 0) {
    context.skip("pi executable unavailable");
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "fleet-discord-real-turn-"));
  const agent = join(directory, "agent");
  mkdirSync(agent);
  const configPath = join(directory, "bridge.env");
  writeFileSync(
    configPath,
    "BRIDGE_BOT_TOKEN=test-secret\nBRIDGE_CHANNEL_ID=100\nBRIDGE_GUILD_ID=200\nBRIDGE_ALLOWED_USER_IDS=300\n",
    { mode: 0o600 },
  );
  let failProvider = false;
  let providerCalls = 0;
  let sent: unknown;
  let recovering = false;
  let abort = new AbortController();
  const provider = createServer((request, response) => {
    if (request.url?.startsWith("/discord/") === true) {
      assert.equal(request.headers.authorization, "Bot test-secret");
      response.setHeader("Content-Type", "application/json");
      const routes: Record<string, unknown> = {
        "/discord/guilds/200": { id: "200", owner_id: "300" },
        "/discord/users/@me": { id: "400", bot: true },
        "/discord/guilds/200/roles": [{ id: "200", permissions: "0" }],
        "/discord/guilds/200/members/400": { user: { id: "400" }, roles: [] },
        "/discord/channels/100": {
          id: "100",
          guild_id: "200",
          type: 0,
          permission_overwrites: [
            { id: "200", type: 0, allow: "0", deny: "1024" },
            { id: "400", type: 1, allow: "68608", deny: "0" },
          ],
        },
        "/discord/channels/100/messages?limit=1": [{ id: "10", channel_id: "100" }],
        "/discord/channels/100/messages?after=10&limit=10": [
          {
            id: "11",
            channel_id: "100",
            type: 0,
            author: { id: "300" },
            content: "hello from Discord",
          },
        ],
        "/discord/channels/100/messages?after=11&limit=10": [],
      };
      if (request.method === "POST" && request.url === "/discord/channels/100/messages") {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          sent = JSON.parse(body) as unknown;
          response.end(JSON.stringify({ id: "12", channel_id: "100" }));
          setTimeout(() => {
            abort.abort();
          }, 10);
        });
      } else if (request.url in routes) {
        response.end(JSON.stringify(routes[request.url]));
        if (recovering && request.url === "/discord/channels/100/messages?after=11&limit=10") {
          setTimeout(() => {
            abort.abort();
          }, 100);
        }
      } else response.writeHead(404).end("{}");
      return;
    }
    assert.equal(request.url, "/v1/chat/completions");
    providerCalls++;
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const messageSchema = z.object({ role: z.string(), content: z.unknown() });
      const payload = z
        .object({ model: z.string(), messages: z.array(messageSchema) })
        .parse(JSON.parse(body));
      assert.equal(payload.model, "local-model");
      assert.ok(
        payload.messages.some(
          (message) =>
            message.role === "user" &&
            JSON.stringify(message.content).includes("hello from Discord"),
        ),
      );
      if (failProvider) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            error: { message: "fake provider failure", type: "invalid_request_error" },
          }),
        );
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        `${modelChunk({ role: "assistant", content: "local reply" }, null)}${modelChunk({}, "stop")}data: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => {
    provider.listen(0, "127.0.0.1", resolve);
  });
  const address = provider.address();
  assert.ok(address !== null && typeof address !== "string");
  writeFileSync(
    join(agent, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
          api: "openai-completions",
          apiKey: "fake",
          models: [{ id: "local-model" }],
        },
      },
    }),
  );
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({ defaultProvider: "local", defaultModel: "local-model" }),
  );
  const originalFetch = globalThis.fetch;
  context.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://discord.com");
    return originalFetch(
      `http://127.0.0.1:${String(address.port)}/discord${url.pathname.slice("/api/v10".length)}${url.search}`,
      init,
    );
  });
  const workerToken = process.env.FLEET_CLAIM_TOKEN;
  delete process.env.FLEET_CLAIM_TOKEN;
  try {
    const exercise = async (failure: boolean) => {
      failProvider = failure;
      const stateDirectory = join(directory, failure ? "failure" : "success");
      abort = new AbortController();
      sent = undefined;
      const timeout = setTimeout(() => {
        abort.abort();
      }, 20_000);
      const run = () =>
        launchDiscordBridge({
          configPath,
          stateDirectory,
          cwd: directory,
          boardUrl: "http://127.0.0.1:1",
          signal: abort.signal,
          pollIntervalMs: 10_000,
          environment: {
            PATH: process.env.PATH,
            HOME: directory,
            PI_CODING_AGENT_DIR: agent,
            PI_OFFLINE: "1",
          },
          startExecutor: (options) =>
            startPiBridgeExecutor({ ...options, executable: which.stdout.trim() }),
        });
      try {
        if (failure) await assert.rejects(run(), /Pi did not complete successfully/u);
        else await run();
      } finally {
        clearTimeout(timeout);
      }
      assert.deepEqual(
        sent,
        failure ? undefined : { content: "local reply", allowed_mentions: { parse: [] } },
      );
      const state = DiscordState.open(stateDirectory, "200:100");
      assert.deepEqual(state.read(), {
        cursor: "11",
        inFlight: failure ? "11" : null,
        sessionActive: failure,
      });
      state.close();
      if (failure) {
        await assert.rejects(run(), /manual recovery/u);
        const recovery = DiscordState.open(stateDirectory, "200:100");
        recovery.recover("11");
        assert.deepEqual(recovery.read(), { cursor: "11", inFlight: null, sessionActive: false });
        recovery.close();
        abort = new AbortController();
        recovering = true;
        const stop = setTimeout(() => {
          abort.abort();
        }, 20_000);
        try {
          await run();
        } finally {
          clearTimeout(stop);
        }
        const recovered = DiscordState.open(stateDirectory, "200:100");
        assert.deepEqual(recovered.read(), { cursor: "11", inFlight: null, sessionActive: false });
        recovered.close();
      }
    };
    await exercise(false);
    await exercise(true);
    assert.equal(providerCalls, 2);
  } finally {
    if (workerToken !== undefined) process.env.FLEET_CLAIM_TOKEN = workerToken;
    await new Promise<void>((resolve) => {
      provider.close(() => {
        resolve();
      });
    });
    rmSync(directory, { recursive: true, force: true });
  }
});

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
