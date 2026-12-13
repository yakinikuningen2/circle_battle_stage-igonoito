ALTER TABLE "post_tags" ADD COLUMN "source" varchar(16) DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "tag_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "post_tags" ADD CONSTRAINT "post_tags_source_check" CHECK ("post_tags"."source" IN ('manual', 'auto'));