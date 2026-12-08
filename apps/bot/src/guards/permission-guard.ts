type PermissionConfig = {
  guildId: string;
  channelId: string;
  roleId?: string;
};

type InteractionSource = {
  guildId: string | null;
  channelId: string | null;
  member: { roles: readonly string[] | { cache: Pick<ReadonlySet<string>, "has"> } } | null;
};

export const hasInteractionPermission = (
  interaction: InteractionSource,
  { guildId, channelId, roleId }: PermissionConfig,
): boolean => {
  if (interaction.guildId !== guildId || interaction.channelId !== channelId) return false;
  if (roleId === undefined) return true;

  const roles = interaction.member?.roles;
  if (!roles) return false;

  return "cache" in roles ? roles.cache.has(roleId) : roles.includes(roleId);
};
