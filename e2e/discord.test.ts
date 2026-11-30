import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { DiscordTransport } from "../src/discord/transport.ts";

void test("Discord transport validates the channel, filters inbound messages, and suppresses mentions", async () => {
  let guild: string | undefined = "200";
  let failed = false;
  let sent: unknown;
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bot test-token");
    response.setHeader("Content-Type", "application/json");
    if (failed) {
      response.writeHead(503).end("{}");
    } else if (request.method === "POST") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        sent = JSON.parse(body) as unknown;
        response.end("{}");
      });
    } else if (request.url === "/channels/100") {
      response.end(JSON.stringify({ id: "100", guild_id: guild, type: 0 }));
    } else if (request.url === "/channels/100/messages?limit=1") {
      response.end(JSON.stringify([{ id: "12" }]));
    } else {
      response.end(
        JSON.stringify([
          { id: "12", author: { id: "300" }, content: " hello " },
          { id: "11", author: { id: "999" }, content: "unauthorized" },
          { id: "10", author: { id: "300", bot: true }, content: "bot" },
          { id: "9", author: { id: "300" }, webhook_id: "500", content: "webhook" },
        ]),
      );
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const discord = new DiscordTransport(
      { token: "test-token", channel: "100", guild: "200", allowed: new Set(["300"]) },
      `http://127.0.0.1:${String(address.port)}`,
    );
    await discord.validateChannel();
    assert.equal(await discord.newestId(), "12");
    assert.deepEqual(await discord.messagesAfter("8"), [
      { id: "9", text: undefined },
      { id: "10", text: undefined },
      { id: "11", text: undefined },
      { id: "12", text: "hello" },
    ]);
    await discord.say("@everyone");
    assert.deepEqual(sent, { content: "@everyone", allowed_mentions: { parse: [] } });
    guild = "201";
    await assert.rejects(discord.validateChannel());
    guild = undefined;
    await assert.rejects(discord.validateChannel());
    failed = true;
    await assert.rejects(discord.messagesAfter("12"));
    await assert.rejects(discord.validateChannel());
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});
