import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readDiscordConfig } from "../src/discord/config.ts";
import { DiscordController } from "../src/discord/controller.ts";
import { DiscordState } from "../src/discord/state.ts";
import { DiscordTransport } from "../src/discord/transport.ts";

void test("Discord transport validates the channel, filters inbound messages, and suppresses mentions", async (context) => {
  let guild: string | undefined = "200";
  let owner = "300";
  let failed = false;
  let deliveryStatus = 200;
  let deliveryBody = JSON.stringify({ id: "18446744073709551615", channel_id: "100" });
  let webhookId: string | null = "500";
  let historyChannel: string | undefined = "100";
  let messageRequests = 0;
  let emptyHistory = false;
  let sent: unknown;
  let roles = [{ id: "200", permissions: "0" }];
  let botRoles: string[] = [];
  let overwrites = [
    { id: "200", type: 0, allow: "0", deny: "1024" },
    { id: "400", type: 1, allow: "68608", deny: "0" },
  ];
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bot test-token");
    response.setHeader("Content-Type", "application/json");
    if (request.url?.startsWith("/channels/100/messages") === true) messageRequests += 1;
    const staticResponses: Record<string, unknown> = {
      "/guilds/200": { id: "200", owner_id: owner },
      "/users/@me": { id: "400", bot: true },
      "/guilds/200/roles": roles,
      "/guilds/200/members/400": { user: { id: "400" }, roles: botRoles },
    };
    const userAgent = request.headers["user-agent"] ?? "";
    if (!/^DiscordBot \(https?:\/\/[^ ,]+, \d+\.\d+\.\d+\)$/u.test(userAgent)) {
      response.writeHead(400).end("{}");
    } else if (failed) {
      response.writeHead(503).end("{}");
    } else if (request.method === "POST" && request.url === "/channels/100/messages") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        sent = JSON.parse(body) as unknown;
        response.writeHead(deliveryStatus).end(deliveryBody);
      });
    } else if (request.method === "GET" && request.url === "/channels/100") {
      response.end(
        JSON.stringify({ id: "100", guild_id: guild, type: 0, permission_overwrites: overwrites }),
      );
    } else if (request.url !== undefined && request.url in staticResponses) {
      response.end(JSON.stringify(staticResponses[request.url]));
    } else if (request.method === "GET" && request.url === "/channels/100/messages?limit=1") {
      response.end(JSON.stringify([{ id: "14", channel_id: historyChannel }]));
    } else if (
      request.method === "GET" &&
      request.url === "/channels/100/messages?after=0&limit=10"
    ) {
      response.end(JSON.stringify([]));
    } else if (
      request.method === "GET" &&
      request.url === "/channels/100/messages?after=8&limit=10"
    ) {
      if (emptyHistory) {
        response.end(
          JSON.stringify([
            { id: "0", channel_id: "100", type: 0, author: { id: "300" }, content: "zero" },
          ]),
        );
        return;
      }
      response.end(
        JSON.stringify([
          { id: "12", channel_id: "100", type: 0, author: { id: "300" }, content: "  hello\n" },
          { id: "11", channel_id: "100", type: 0, author: { id: "999" }, content: "unauthorized" },
          {
            id: "10",
            channel_id: "100",
            type: 0,
            author: { id: "300", bot: true },
            content: "bot",
          },
          {
            id: "9",
            channel_id: "100",
            type: 0,
            author: { id: "300" },
            webhook_id: webhookId,
            content: "webhook",
          },
          { id: "13", channel_id: "100", type: 18, author: { id: "300" }, content: "thread title" },
          {
            id: "14",
            channel_id: historyChannel,
            type: 19,
            author: { id: "300" },
            content: " reply ",
          },
          { id: "15", channel_id: "100", type: 0, author: { id: "300" }, content: " \t\n" },
        ]),
      );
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
    const fetchLoopback = globalThis.fetch;
    context.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
      const url = new URL(input);
      assert.equal(url.origin, "https://discord.com");
      assert.ok(url.pathname.startsWith("/api/v10/"));
      return fetchLoopback(
        `http://127.0.0.1:${String(address.port)}${url.pathname.slice("/api/v10".length)}${url.search}`,
        init,
      );
    });
    const configDirectory = mkdtempSync(join(tmpdir(), "fleet-discord-config-"));
    const configFile = join(configDirectory, "bridge.env");
    let discord: DiscordTransport;
    try {
      writeFileSync(
        configFile,
        `BRIDGE_BOT_TOKEN='test-token'\nexport BRIDGE_CHANNEL_ID=100\nBRIDGE_GUILD_ID=200\nBRIDGE_ALLOWED_USER_IDS="300"\n`,
        { mode: 0o600 },
      );
      discord = new DiscordTransport(readDiscordConfig(configFile));
      chmodSync(configFile, 0o644);
      assert.throws(() => readDiscordConfig(configFile), /owner-only/u);
      chmodSync(configFile, 0o600);
      symlinkSync(configFile, join(configDirectory, "link"));
      assert.throws(() => readDiscordConfig(join(configDirectory, "link")));
      writeFileSync(configFile, "BRIDGE_BOT_TOKEN=test-token\nBRIDGE_BOT_TOKEN=again\n");
      assert.throws(() => readDiscordConfig(configFile), /Duplicate Discord configuration/u);
    } finally {
      rmSync(configDirectory, { recursive: true, force: true });
    }
    for (const config of [
      { token: "test-token", channel: "0", guild: "200", allowed: new Set(["300"]) },
      { token: "test-token", channel: "100", guild: "0", allowed: new Set(["300"]) },
      { token: "test-token", channel: "100", guild: "200", allowed: new Set(["0"]) },
    ])
      assert.throws(() => new DiscordTransport(config), { name: "ZodError" });
    assert.throws(
      () =>
        new DiscordTransport({
          token: "secret\nvalue",
          channel: "100",
          guild: "200",
          allowed: new Set(["300"]),
        }),
      { message: "Discord token and user allowlist are required" },
    );
    assert.deepEqual(await discord.messagesAfter("0"), []);
    owner = "999";
    roles = [
      { id: "200", permissions: "68608" },
      { id: "888", permissions: "8" },
    ];
    overwrites = [
      { id: "888", type: 0, allow: "1024", deny: "0" },
      { id: "999", type: 1, allow: "1024", deny: "0" },
    ];
    assert.equal(await discord.newestId(), "14");
    roles = [{ id: "200", permissions: "8" }];
    overwrites = [{ id: "400", type: 1, allow: "0", deny: "68608" }];
    assert.equal(await discord.newestId(), "14");
    roles = [{ id: "200", permissions: "0" }];
    owner = "400";
    assert.equal(await discord.newestId(), "14");
    owner = "300";
    overwrites = [];
    await assert.rejects(discord.newestId(), /read history/u);
    overwrites = [{ id: "200", type: 0, allow: "0", deny: "1024" }];
    await assert.rejects(discord.newestId(), /read history/u);
    overwrites.push({ id: "400", type: 1, allow: "3072", deny: "0" });
    await assert.rejects(discord.newestId(), /read history/u);
    overwrites[1] = { id: "400", type: 1, allow: "68608", deny: "0" };
    overwrites.push({ id: "400", type: 1, allow: "68608", deny: "0" });
    await assert.rejects(discord.newestId(), /Invalid Discord permission overwrites/u);
    overwrites.pop();
    botRoles = ["500"];
    await assert.rejects(discord.newestId(), /unknown role/u);
    roles.push({ id: "500", permissions: "68608" });
    overwrites = [
      { id: "200", type: 0, allow: "0", deny: "1024" },
      { id: "500", type: 0, allow: "0", deny: "2048" },
      { id: "400", type: 1, allow: "1024", deny: "0" },
    ];
    await assert.rejects(discord.newestId(), /read history/u);
    overwrites[2] = { id: "400", type: 1, allow: "3072", deny: "0" };
    assert.equal(await discord.newestId(), "14");
    overwrites[2] = { id: "400", type: 1, allow: "3072", deny: "65536" };
    await assert.rejects(discord.newestId(), /read history/u);
    botRoles = [];
    roles = [{ id: "200", permissions: "0" }];
    overwrites = [
      { id: "200", type: 0, allow: "0", deny: "1024" },
      { id: "400", type: 1, allow: "68608", deny: "0" },
    ];
    emptyHistory = true;
    await assert.rejects(discord.messagesAfter("8"), { name: "ZodError" });
    emptyHistory = false;
    messageRequests = 0;
    guild = "201";
    await assert.rejects(discord.newestId(), /Discord guild or channel mismatch/u);
    assert.equal(messageRequests, 0);
    guild = "200";
    assert.equal(await discord.newestId(), "14");
    assert.deepEqual(await discord.messagesAfter("8"), [
      { id: "9", text: undefined },
      { id: "10", text: undefined },
      { id: "11", text: undefined },
      { id: "12", text: "  hello\n" },
      { id: "13", text: undefined },
      { id: "14", text: " reply " },
      { id: "15", text: undefined },
    ]);
    const directory = mkdtempSync(join(tmpdir(), "fleet-discord-transport-"));
    const state = DiscordState.open(directory, "200:100");
    try {
      state.initialize("8");
      state.beginSession();
      const prompts: string[] = [];
      const controller = new DiscordController(state, discord, (prompt) => {
        prompts.push(prompt);
        return Promise.resolve("@everyone");
      });
      await controller.poll();
      assert.deepEqual(prompts, ["  hello\n", " reply "]);
      assert.deepEqual(sent, { content: "@everyone", allowed_mentions: { parse: [] } });
      assert.deepEqual(state.read(), { cursor: "15", inFlight: null, sessionActive: true });
      state.finishSession();
    } finally {
      state.close();
      rmSync(directory, { recursive: true, force: true });
    }
    for (const invalidChannel of ["101", undefined]) {
      historyChannel = invalidChannel;
      await assert.rejects(discord.newestId(), { name: "ZodError" });
      await assert.rejects(discord.messagesAfter("8"), { name: "ZodError" });
    }
    historyChannel = "100";
    webhookId = null;
    await assert.rejects(discord.messagesAfter("8"), { name: "ZodError" });
    await discord.say("@everyone");
    assert.deepEqual(sent, { content: "@everyone", allowed_mentions: { parse: [] } });
    const beforeSecret = messageRequests;
    await assert.rejects(discord.say("prefix test-token suffix"), {
      message: "Discord reply contains the bot token",
    });
    assert.equal(messageRequests, beforeSecret);
    assert.deepEqual(sent, { content: "@everyone", allowed_mentions: { parse: [] } });
    for (const invalidAcknowledgment of [
      {},
      { id: "13" },
      { channel_id: "100" },
      { id: "invalid", channel_id: "100" },
      { id: "0", channel_id: "100" },
      { id: "18446744073709551616", channel_id: "100" },
      { id: "13", channel_id: "101" },
    ]) {
      deliveryBody = JSON.stringify(invalidAcknowledgment);
      await assert.rejects(discord.say("invalid acknowledgment"), { name: "ZodError" });
    }
    deliveryStatus = 204;
    deliveryBody = "";
    await assert.rejects(discord.say("unacknowledged"), SyntaxError);
    guild = "201";
    const previousMessageRequests = messageRequests;
    await assert.rejects(discord.newestId(), /Discord guild or channel mismatch/u);
    await assert.rejects(discord.messagesAfter("8"), /Discord guild or channel mismatch/u);
    await assert.rejects(discord.say("blocked"), /Discord guild or channel mismatch/u);
    guild = undefined;
    await assert.rejects(discord.messagesAfter("8"), { name: "ZodError" });
    assert.equal(messageRequests, previousMessageRequests);
    failed = true;
    await assert.rejects(discord.messagesAfter("8"), /HTTP 503/u);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});
