CREATE TABLE "installation" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"setup_code" uuid,
	CONSTRAINT "single_installation" CHECK ("installation"."singleton")
);
--> statement-breakpoint
INSERT INTO "installation" ("setup_code")
SELECT CASE WHEN EXISTS (SELECT 1 FROM "user" WHERE "role" = 'admin')
	THEN NULL ELSE gen_random_uuid() END;
