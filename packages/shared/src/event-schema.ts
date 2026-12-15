import { z } from "zod";
import { isoUtcDatetimeSchema, postIdSchema, postResponseSchema } from "./post-schema";

export const POST_EVENTS_WS_PATH = "/api/events";
export const POST_EVENTS_WS_PING_MESSAGE = "ping";
export const POST_EVENTS_WS_PONG_MESSAGE = "pong";

export const POST_EVENT_TYPES = [
  "post.created",
  "post.updated",
  "post.deleted",
  "challenges.changed",
] as const;

export const postCreatedEventSchema = z.object({
  type: z.literal("post.created"),
  completedChallengeId: z.string().uuid().optional(),
  eventId: z.string().uuid(),
  occurredAt: isoUtcDatetimeSchema,
  post: postResponseSchema,
});

export const postUpdatedEventSchema = z.object({
  type: z.literal("post.updated"),
  eventId: z.string().uuid(),
  occurredAt: isoUtcDatetimeSchema,
  post: postResponseSchema,
});

export const postDeletedEventSchema = z.object({
  type: z.literal("post.deleted"),
  eventId: z.string().uuid(),
  occurredAt: isoUtcDatetimeSchema,
  postId: postIdSchema,
});

const challengesChangedSchema = z.object({
  type: z.literal("challenges.changed"),
  resyncPosts: z.boolean().optional(),
  eventId: z.string().uuid(),
  occurredAt: isoUtcDatetimeSchema,
});

export const postDiffEventSchema = z.discriminatedUnion("type", [
  postCreatedEventSchema,
  postUpdatedEventSchema,
  postDeletedEventSchema,
  challengesChangedSchema,
]);

export const postStreamConnectedEventSchema = z.object({
  type: z.literal("connected"),
  eventId: z.string().uuid(),
  occurredAt: isoUtcDatetimeSchema,
});

export const postStreamServerMessageSchema = z.discriminatedUnion("type", [
  postStreamConnectedEventSchema,
  postCreatedEventSchema,
  postUpdatedEventSchema,
  postDeletedEventSchema,
  challengesChangedSchema,
]);

export type PostCreatedEvent = z.infer<typeof postCreatedEventSchema>;
export type PostUpdatedEvent = z.infer<typeof postUpdatedEventSchema>;
export type PostDeletedEvent = z.infer<typeof postDeletedEventSchema>;
export type PostDiffEvent = z.infer<typeof postDiffEventSchema>;
export type PostStreamConnectedEvent = z.infer<typeof postStreamConnectedEventSchema>;
export type PostStreamServerMessage = z.infer<typeof postStreamServerMessageSchema>;
