-- Preserve 0006. Refuse to drop populated data or dependent objects.
DO $guard$
BEGIN
  LOCK TABLE "posts", "activity_access", "contest_entries", "contest_votes" IN ACCESS EXCLUSIVE MODE NOWAIT;
  IF EXISTS (SELECT 1 FROM "activity_access")
    OR EXISTS (SELECT 1 FROM "contest_entries")
    OR EXISTS (SELECT 1 FROM "contest_votes")
    OR EXISTS (SELECT 1 FROM "posts" WHERE "contest_reason" IS NOT NULL)
  THEN
    RAISE EXCEPTION '0007 stopped: retained activity data requires review';
  END IF;
  DROP TABLE "contest_votes";
  DROP TABLE "contest_entries";
  DROP TABLE "activity_access";
  ALTER TABLE "posts" DROP COLUMN "contest_reason";
END
$guard$;
--> statement-breakpoint
CREATE INDEX "gacha_active_id_idx" ON "gacha_players" USING btree (("active"->>'id')) WHERE "active" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "gacha_active_started_idx" ON "gacha_players" USING btree (("active"->>'startedAt') DESC) WHERE "active" IS NOT NULL;
