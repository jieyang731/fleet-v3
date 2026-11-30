import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { DiscordTransport } from "../src/discord/transport.ts";

void test("Discord transport validates the channel, filters inbound messages, and suppresses mentions", async (context) => {
  let guild: string | undefined = "200";
  let failed = false;
  let deliveryStatus = 200;
  let deliveryBody = JSON.stringify({ id: "18446744073709551615", channel_id: "100" });
  let webhookId: string | null = "500";
  let historyChannel: string | undefined = "100";
  let messageRequests = 0;
  let emptyHistory = false;
  let sent: unknown;
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bot test-token");
    response.setHeader("Content-Type", "application/json");
    if (request.url?.startsWith("/channels/100/messages") === true) messageRequests += 1;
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
      response.end(JSON.stringify({ id: "100", guild_id: guild, type: 0 }));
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
    const discord = new DiscordTransport({
      token: "test-token",
      channel: "100",
      guild: "200",
      allowed: new Set(["300"]),
    });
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
    emptyHistory = true;
    await assert.rejects(discord.messagesAfter("8"), { name: "ZodError" });
    emptyHistory = false;
    messageRequests = 0;
    guild = "201";
    await assert.rejects(discord.newestId(), /does not match configured guild and channel/u);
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
    await assert.rejects(discord.newestId(), /does not match configured guild and channel/u);
    await assert.rejects(
      discord.messagesAfter("8"),
      /does not match configured guild and channel/u,
    );
    await assert.rejects(discord.say("blocked"), /does not match configured guild and channel/u);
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
