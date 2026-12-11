CREATE TABLE "post_idempotency_keys" (
	"key" varchar(128) PRIMARY KEY NOT NULL,
	"request_hash" varchar(64) NOT NULL,
	"post_id" uuid,
	"response_payload" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "post_idempotency_keys_post_id_unique" UNIQUE("post_id"),
	CONSTRAINT "post_idempotency_keys_post_id_payload_check" CHECK ("post_idempotency_keys"."post_id" IS NULL OR ("post_idempotency_keys"."response_payload" IS NOT NULL AND jsonb_typeof("post_idempotency_keys"."response_payload") = 'object'))
);
--> statement-breakpoint
ALTER TABLE "post_idempotency_keys" ADD CONSTRAINT "post_idempotency_keys_post_id_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."posts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "post_idempotency_keys_expires_at_idx" ON "post_idempotency_keys" USING btree ("expires_at");