CREATE TABLE "activity_access" (
	"digest" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"discord_id" varchar(64) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "contest_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"post_id" uuid,
	"work_hash" text NOT NULL,
	"month" varchar(7) NOT NULL,
	"creators" text[] NOT NULL,
	CONSTRAINT "contest_entries_post_id_unique" UNIQUE("post_id"),
	CONSTRAINT "contest_entries_work_hash_unique" UNIQUE("work_hash")
);
--> statement-breakpoint
CREATE TABLE "contest_votes" (
	"entry_id" uuid NOT NULL,
	"discord_id" varchar(64) NOT NULL,
	"reaction" text NOT NULL,
	CONSTRAINT "contest_votes_entry_id_discord_id_reaction_pk" PRIMARY KEY("entry_id","discord_id","reaction"),
	CONSTRAINT "valid_reaction" CHECK ("contest_votes"."reaction" IN ('waste','idea','tech','why'))
);
--> statement-breakpoint
CREATE TABLE "gacha_players" (
	"discord_id" varchar(64) PRIMARY KEY NOT NULL,
	"history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"active" jsonb,
	"starts" integer DEFAULT 0 NOT NULL,
	"completed_post_id" uuid,
	"last_interaction_id" varchar(20)
);
--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "prompt" jsonb;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "contest_reason" text;--> statement-breakpoint
ALTER TABLE "contest_entries" ADD CONSTRAINT "contest_entries_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contest_votes" ADD CONSTRAINT "contest_votes_entry_id_contest_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."contest_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gacha_players" ADD CONSTRAINT "gacha_players_completed_post_id_posts_id_fk" FOREIGN KEY ("completed_post_id") REFERENCES "public"."posts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_expiry_idx" ON "activity_access" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "contest_month_idx" ON "contest_entries" USING btree ("month");