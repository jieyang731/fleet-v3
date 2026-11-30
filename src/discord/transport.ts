import { z } from "zod";

const cursorSchema = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,19})$/u)
  .refine((id) => id.length < 20 || id <= "18446744073709551615");
const snowflake = cursorSchema.refine((id) => id !== "0");
const messageSchema = z.object({
  type: z.int(),
  content: z.string(),
  author: z.object({ id: snowflake, bot: z.boolean().optional() }),
  webhook_id: snowflake.optional(),
});

export interface DiscordMessage {
  readonly id: string;
  readonly text: string | undefined;
}

export interface DiscordConfig {
  readonly token: string;
  readonly channel: string;
  readonly guild: string;
  readonly allowed: ReadonlySet<string>;
}

export class DiscordTransport {
  private readonly config: DiscordConfig;
  private readonly base: string;

  public constructor(config: DiscordConfig, base = "https://discord.com/api/v10") {
    snowflake.parse(config.channel);
    snowflake.parse(config.guild);
    if (!/^[\u0021-\u007E]+$/u.test(config.token) || config.allowed.size === 0)
      throw new Error("Discord token and user allowlist are required");
    for (const id of config.allowed) snowflake.parse(id);
    this.config = config;
    this.base = base;
  }

  private async request(path: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = {
      Authorization: `Bot ${this.config.token}`,
      "User-Agent": "DiscordBot (https://github.com/1yian/fleet-v3, 0.1.0)",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${this.base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new Error(`Discord request failed with HTTP ${String(response.status)}`);
    const result: unknown = await response.json();
    return result;
  }

  private async validateChannel(): Promise<void> {
    const channel = z
      .object({ id: snowflake, guild_id: snowflake, type: z.literal(0) })
      .parse(await this.request(`/channels/${this.config.channel}`));
    if (channel.id !== this.config.channel || channel.guild_id !== this.config.guild)
      throw new Error("Discord channel does not match configured guild and channel");
  }

  private async requestMessages(query: string, body?: unknown): Promise<unknown> {
    await this.validateChannel();
    return this.request(`/channels/${this.config.channel}/messages${query}`, body);
  }

  private messageIdentitySchema() {
    return z.object({ id: snowflake, channel_id: z.literal(this.config.channel) });
  }

  public async newestId(): Promise<string> {
    const messages = z
      .array(this.messageIdentitySchema())
      .max(1)
      .parse(await this.requestMessages("?limit=1"));
    return messages[0]?.id ?? "0";
  }

  public async messagesAfter(cursor: string): Promise<DiscordMessage[]> {
    cursorSchema.parse(cursor);
    const messages = z
      .array(messageSchema.extend(this.messageIdentitySchema().shape))
      .parse(await this.requestMessages(`?after=${cursor}&limit=10`));
    return messages
      .map((message) => ({
        id: message.id,
        text:
          (message.type === 0 || message.type === 19) &&
          message.author.bot !== true &&
          message.webhook_id === undefined &&
          this.config.allowed.has(message.author.id) &&
          message.content.trim() !== ""
            ? message.content
            : undefined,
      }))
      .toSorted((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
  }

  public async say(text: string): Promise<void> {
    const response = await this.requestMessages("", {
      content: text,
      allowed_mentions: { parse: [] },
    });
    this.messageIdentitySchema().parse(response);
  }
}
