import { z } from "zod";

export const INTERACTION_TYPE = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  MODAL_SUBMIT: 5,
} as const;

export const APPLICATION_COMMAND_TYPE = { CHAT_INPUT: 1 } as const;

export const INTERACTION_RESPONSE_TYPE = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
  MODAL: 9,
} as const;

export const DISCORD_COMPONENT_TYPE = {
  ACTION_ROW: 1,
  BUTTON: 2,
  STRING_SELECT: 3,
  TEXT_INPUT: 4,
  LABEL: 18,
} as const;

export const BUTTON_STYLE = {
  PRIMARY: 1,
  SECONDARY: 2,
  SUCCESS: 3,
  DANGER: 4,
} as const;

export const TEXT_INPUT_STYLE = {
  SHORT: 1,
  PARAGRAPH: 2,
} as const;

export const EPHEMERAL_FLAG = 64;

const discordUserSchema = z.object({
  id: z.string().min(1),
  username: z.string().optional(),
  avatar: z.string().nullable().optional(),
  global_name: z.string().nullable().optional(),
});

const discordMemberSchema = z.object({
  user: discordUserSchema.optional(),
  avatar: z.string().nullable().optional(),
  nick: z.string().nullable().optional(),
  roles: z.array(z.string()).default([]),
});

const textInputSubmittedSchema = z.object({
  type: z.literal(DISCORD_COMPONENT_TYPE.TEXT_INPUT),
  custom_id: z.string(),
  value: z.string().optional(),
});

const stringSelectSubmittedSchema = z.object({
  type: z.literal(DISCORD_COMPONENT_TYPE.STRING_SELECT),
  custom_id: z.string(),
  values: z.array(z.string()).optional(),
});

const unknownInnerComponentSchema = z.object({
  type: z.number(),
  custom_id: z.string().optional(),
});

const innerModalComponentSchema = z.union([
  textInputSubmittedSchema,
  stringSelectSubmittedSchema,
  unknownInnerComponentSchema,
]);

const labelSubmittedSchema = z.object({
  type: z.literal(DISCORD_COMPONENT_TYPE.LABEL),
  component: innerModalComponentSchema,
});

const actionRowSubmittedSchema = z.object({
  type: z.literal(DISCORD_COMPONENT_TYPE.ACTION_ROW),
  components: z.array(innerModalComponentSchema),
});

const unknownTopComponentSchema = z.object({
  type: z.number(),
});

export const modalSubmittedComponentSchema = z.union([
  labelSubmittedSchema,
  actionRowSubmittedSchema,
  unknownTopComponentSchema,
]);

export type ModalSubmittedComponent = z.infer<typeof modalSubmittedComponentSchema>;

const baseInteractionSchema = z.object({
  id: z.string().min(1),
  application_id: z.string().min(1),
  token: z.string().min(1),
  guild_id: z.string().nullable().optional(),
  channel_id: z.string().nullable().optional(),
  member: discordMemberSchema.nullable().optional(),
  user: discordUserSchema.nullable().optional(),
});

const pingInteractionSchema = z.object({
  id: z.string().optional(),
  type: z.literal(INTERACTION_TYPE.PING),
});

const applicationCommandInteractionSchema = baseInteractionSchema.extend({
  type: z.literal(INTERACTION_TYPE.APPLICATION_COMMAND),
  data: z.object({
    type: z.number(),
    name: z.string().min(1),
    options: z.array(z.object({ name: z.string(), value: z.unknown() })).optional(),
  }),
});

const sourceMessageField = { message: z.unknown().optional() };

const messageComponentInteractionSchema = baseInteractionSchema.extend({
  ...sourceMessageField,
  type: z.literal(INTERACTION_TYPE.MESSAGE_COMPONENT),
  data: z.object({
    custom_id: z.string().min(1),
    component_type: z.number(),
    values: z.array(z.string()).optional(),
  }),
});

const modalSubmitInteractionSchema = baseInteractionSchema.extend({
  ...sourceMessageField,
  type: z.literal(INTERACTION_TYPE.MODAL_SUBMIT),
  data: z.object({
    custom_id: z.string().min(1),
    components: z.array(modalSubmittedComponentSchema).default([]),
  }),
});

const otherInteractionSchema = baseInteractionSchema.extend({
  type: z.number(),
});

export const discordInteractionSchema = z.union([
  pingInteractionSchema,
  applicationCommandInteractionSchema,
  messageComponentInteractionSchema,
  modalSubmitInteractionSchema,
  otherInteractionSchema,
]);

export type DiscordInteraction = z.infer<typeof discordInteractionSchema>;
export type ApplicationCommandInteractionPayload = z.infer<
  typeof applicationCommandInteractionSchema
>;
export type MessageComponentInteractionPayload = z.infer<typeof messageComponentInteractionSchema>;
export type ModalSubmitInteractionPayload = z.infer<typeof modalSubmitInteractionSchema>;
