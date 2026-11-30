# Discord permission validation

The transport checks the guild, channel, roles, bot member, and channel permission overwrites before every history read and send. The channel must be a guild text channel in the configured guild. The bot must have View Channel, Send Messages, and Read Message History. The author allowlist limits whose messages the bridge processes; it does not limit who can read channel replies. Every channel reader can see replies and their Fleet context. Choose a channel whose readers are trusted to receive that context.

These API calls are not an atomic permissions snapshot. Guild owners and users with permission to manage roles or channels can change access between a check and a message. Channel ACLs can change, so recheck the readers after configuration changes. The bot's Message Content intent and working message delivery must also be verified during setup. A successful history request alone does not prove that Discord delivered message content or that all historical messages are visible.

The launcher and complete bridge are staged and require review and verification before enabling.
