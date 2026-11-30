import { z } from "zod";

const id = z
  .string()
  .regex(/^[1-9]\d{0,19}$/u)
  .refine((value) => BigInt(value) <= 18_446_744_073_709_551_615n);
const bits = z.string().regex(/^\d+$/u).transform(BigInt);
const roleSchema = z.object({ id, permissions: bits });
const overwriteSchema = z.object({
  id,
  type: z.union([z.literal(0), z.literal(1)]),
  allow: bits,
  deny: bits,
});
const view = 1024n;
const send = 2048n;
const history = 65_536n;
const administrator = 8n;
type Overwrite = z.infer<typeof overwriteSchema>;

interface PermissionConfig {
  readonly channel: string;
  readonly guild: string;
  readonly allowed: ReadonlySet<string>;
}

function has(permissions: bigint, permission: bigint): boolean {
  return (permissions / permission) % 2n === 1n;
}

function validatePrivacy(
  config: PermissionConfig,
  bot: string,
  overwrites: Overwrite[],
): Overwrite {
  if (
    new Set(overwrites.map((item) => `${String(item.type)}:${item.id}`)).size !== overwrites.length
  )
    throw new Error("Invalid Discord permission overwrites");
  const everyone = overwrites.find((item) => item.type === 0 && item.id === config.guild);
  if (everyone === undefined || !has(everyone.deny, view) || has(everyone.allow, view))
    throw new Error("Discord channel must deny view to everyone");
  for (const overwrite of overwrites) {
    if (overwrite.type === 0 && overwrite.id !== config.guild && has(overwrite.allow, view))
      throw new Error("Discord role grants channel view");
    if (
      overwrite.type === 1 &&
      overwrite.id !== bot &&
      !config.allowed.has(overwrite.id) &&
      has(overwrite.allow, view)
    )
      throw new Error("Discord channel has an unallowlisted reader");
  }
  return everyone;
}

function botHasPermission(
  permission: bigint,
  rolePermissions: bigint[],
  everyone: Overwrite,
  roleOverwrites: Overwrite[],
  individual: Overwrite | undefined,
): boolean {
  let granted = rolePermissions.some((value) => has(value, permission));
  if (has(everyone.deny, permission)) granted = false;
  if (has(everyone.allow, permission)) granted = true;
  if (roleOverwrites.some((item) => has(item.deny, permission))) granted = false;
  if (roleOverwrites.some((item) => has(item.allow, permission))) granted = true;
  if (individual !== undefined && has(individual.deny, permission)) granted = false;
  if (individual !== undefined && has(individual.allow, permission)) granted = true;
  return granted;
}

export async function verifyDiscordPermissions(
  config: PermissionConfig,
  request: (path: string) => Promise<unknown>,
): Promise<void> {
  const guild = z.object({ id, owner_id: id }).parse(await request(`/guilds/${config.guild}`));
  const channel = z
    .object({
      id,
      guild_id: id,
      type: z.literal(0),
      permission_overwrites: z.array(overwriteSchema),
    })
    .parse(await request(`/channels/${config.channel}`));
  if (
    guild.id !== config.guild ||
    channel.id !== config.channel ||
    channel.guild_id !== config.guild
  )
    throw new Error("Discord guild or channel mismatch");
  const bot = z.object({ id, bot: z.literal(true) }).parse(await request("/users/@me"));
  const roles = z.array(roleSchema).parse(await request(`/guilds/${config.guild}/roles`));
  const member = z
    .object({ user: z.object({ id }), roles: z.array(id) })
    .parse(await request(`/guilds/${config.guild}/members/${bot.id}`));
  if (member.user.id !== bot.id) throw new Error("Discord bot member mismatch");
  if (!config.allowed.has(guild.owner_id))
    throw new Error("Discord guild owner must be allowlisted");
  const roleMap = new Map(roles.map((role) => [role.id, role.permissions]));
  if (roleMap.size !== roles.length || !roleMap.has(config.guild))
    throw new Error("Invalid Discord roles");
  if (roles.some((role) => has(role.permissions, administrator)))
    throw new Error("Discord administrator roles prevent private channel verification");
  const overwrites = channel.permission_overwrites;
  const everyone = validatePrivacy(config, bot.id, overwrites);
  const rolePermissions = [config.guild, ...member.roles].map((role) => {
    const value = roleMap.get(role);
    if (value === undefined) throw new Error("Discord bot has an unknown role");
    return value;
  });
  const roleOverwrites = overwrites.filter(
    (item) => item.type === 0 && member.roles.includes(item.id),
  );
  const individual = overwrites.find((item) => item.type === 1 && item.id === bot.id);
  if (
    ![view, send, history].every((permission) =>
      botHasPermission(permission, rolePermissions, everyone, roleOverwrites, individual),
    )
  )
    throw new Error("Discord bot lacks channel view, send, or read history permission");
}
