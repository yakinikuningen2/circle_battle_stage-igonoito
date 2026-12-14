CREATE TABLE "authors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"discord_user_id" varchar(64) NOT NULL,
	"display_name" varchar(50) NOT NULL,
	"github_username" varchar(39),
	"x_username" varchar(15),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "authors_discord_user_id_unique" UNIQUE("discord_user_id")
);
