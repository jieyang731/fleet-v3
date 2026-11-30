import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import type { DiscordConfig } from "./transport.ts";

const keys = new Set([
  "BRIDGE_BOT_TOKEN",
  "BRIDGE_CHANNEL_ID",
  "BRIDGE_GUILD_ID",
  "BRIDGE_ALLOWED_USER_IDS",
]);

function required(values: ReadonlyMap<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined || value === "")
    throw new Error("Discord configuration requires token, channel, guild, and user allowlist");
  return value;
}

export function readDiscordConfig(path: string): DiscordConfig {
  const fd = openSync(path, constants.O_RDONLY + constants.O_NOFOLLOW);
  let contents: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.mode % 0o100 !== 0 || stat.uid !== process.getuid?.())
      throw new Error("Discord configuration must be an owner-only file owned by the current user");
    contents = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const values = new Map<string, string>();
  for (const line of contents.split(/\r?\n/u)) {
    const assignment = /^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line.trim());
    const name = assignment?.[1];
    if (name === undefined || !keys.has(name)) continue;
    if (values.has(name)) throw new Error(`Duplicate Discord configuration: ${name}`);
    const raw = assignment?.[2] ?? "";
    const quoted = /^(["'])(.*)\1$/u.exec(raw);
    values.set(name, quoted?.[2] ?? raw);
  }
  const token = required(values, "BRIDGE_BOT_TOKEN");
  const channel = required(values, "BRIDGE_CHANNEL_ID");
  const guild = required(values, "BRIDGE_GUILD_ID");
  const allowed = required(values, "BRIDGE_ALLOWED_USER_IDS");
  return { token, channel, guild, allowed: new Set(allowed.split(/[\s,]+/u).filter(Boolean)) };
}
