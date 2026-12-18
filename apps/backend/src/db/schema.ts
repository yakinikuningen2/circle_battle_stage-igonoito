import { POST_STATUSES, type GachaState, type PostTeam, type Prompt } from "@logeek/shared";
import { relations, sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const postStatusEnum = pgEnum("post_status", POST_STATUSES);

export const posts = pgTable(
  "posts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    prompt: jsonb("prompt").$type<Prompt>(),
    team: jsonb("team").$type<PostTeam>(),
    title: varchar("title", { length: 100 }).notNull(),
    url: text("url").notNull(),
    comment: text("comment").notNull().default(""),
    status: postStatusEnum("status").notNull().default("wip"),
    ogpImageUrl: text("ogp_image_url"),
    authorDiscordId: varchar("author_discord_id", { length: 64 }).notNull(),
    tagVersion: integer("tag_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("posts_created_at_idx").on(table.createdAt),
    index("posts_author_discord_id_idx").on(table.authorDiscordId),
  ],
);

export const gachaPlayers = pgTable(
  "gacha_players",
  {
    discordId: varchar("discord_id", { length: 64 }).primaryKey(),
    history: jsonb("history").$type<GachaState["history"]>().notNull().default([]),
    active: jsonb("active").$type<GachaState["active"]>(),
    starts: integer("starts").notNull().default(0),
    completedPostId: uuid("completed_post_id").references(() => posts.id, { onDelete: "set null" }),
    lastInteractionId: varchar("last_interaction_id", { length: 20 }),
  },
  (t) => [
    index("gacha_active_id_idx")
      .on(sql`(${t.active}->>'id')`)
      .where(sql`${t.active} is not null`),
    index("gacha_active_started_idx")
      .on(sql`(${t.active}->>'startedAt') desc`)
      .where(sql`${t.active} is not null`),
  ],
);

export const tags = pgTable("tags", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: varchar("name", { length: 30 }).notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const POST_TAG_SOURCES = ["manual", "auto"] as const;
export type PostTagSource = (typeof POST_TAG_SOURCES)[number];

export const postTags = pgTable(
  "post_tags",
  {
    postId: uuid("post_id")
      .notNull()
      .references(() => posts.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    source: varchar("source", { length: 16 }).$type<PostTagSource>().notNull().default("manual"),
  },
  (table) => [
    primaryKey({ columns: [table.postId, table.tagId] }),
    index("post_tags_tag_id_idx").on(table.tagId),
    check("post_tags_source_check", sql`${table.source} IN ('manual', 'auto')`),
  ],
);

export const postIdempotencyKeys = pgTable(
  "post_idempotency_keys",
  {
    key: varchar("key", { length: 128 }).primaryKey(),
    requestHash: varchar("request_hash", { length: 64 }).notNull(),
    postId: uuid("post_id")
      .unique()
      .references(() => posts.id, { onDelete: "set null" }),
    responsePayload: jsonb("response_payload"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("post_idempotency_keys_expires_at_idx").on(table.expiresAt),
    check(
      "post_idempotency_keys_post_id_payload_check",
      sql`${table.postId} IS NULL OR (${table.responsePayload} IS NOT NULL AND jsonb_typeof(${table.responsePayload}) = 'object')`,
    ),
  ],
);

export const authors = pgTable("authors", {
  id: uuid("id").defaultRandom().primaryKey(),
  discordUserId: varchar("discord_user_id", { length: 64 }).notNull().unique(),
  displayName: varchar("display_name", { length: 50 }).notNull(),
  githubUsername: varchar("github_username", { length: 39 }),
  xUsername: varchar("x_username", { length: 30 }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const postsRelations = relations(posts, ({ many }) => ({
  postTags: many(postTags),
}));

export const tagsRelations = relations(tags, ({ many }) => ({
  postTags: many(postTags),
}));

export const postTagsRelations = relations(postTags, ({ one }) => ({
  post: one(posts, {
    fields: [postTags.postId],
    references: [posts.id],
  }),
  tag: one(tags, {
    fields: [postTags.tagId],
    references: [tags.id],
  }),
}));
