# Discord permission validation

The transport checks the guild, channel, roles, bot member, and channel permission overwrites before every history read and send. The channel must be a guild text channel. The guild owner must be in the user allowlist. No guild role may have Administrator permission. The channel must explicitly deny View Channel to @everyone and must not grant View Channel to any role. Only the bot and allowlisted users may have an individual View Channel grant. The bot must have View Channel, Send Messages, and Read Message History. This deliberately restrictive policy can reject a private channel whose readers are otherwise trusted. It does not enumerate guild members or require the privileged server members intent.

These API calls are not an atomic permissions snapshot. Guild administrators can change access between a check and a message. Operate only in a guild whose administrators are trusted to maintain privacy, and recheck access after configuration changes. The bot's message content intent and working message delivery must also be verified during setup. A successful history request alone does not prove that Discord delivered message content or that all historical messages are visible.

This validation is not a production launcher. The controller, session recovery, and manual recovery procedure must be integrated and reviewed before enabling the bridge.
