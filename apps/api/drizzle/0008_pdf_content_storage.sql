CREATE TABLE "pdf_objects" (
	"object_key" text PRIMARY KEY NOT NULL,
	"sha256" text,
	CONSTRAINT "pdf_objects_sha256_unique" UNIQUE("sha256")
);
--> statement-breakpoint
ALTER TABLE "api_uploads" ADD COLUMN "object_key" text;--> statement-breakpoint
ALTER TABLE "api_uploads" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "api_uploads" SET "object_key" = 'uploads/' || "id" || '.pdf', "created_at" = "expires_at" - interval '24 hours';--> statement-breakpoint
ALTER TABLE "api_uploads" ALTER COLUMN "object_key" SET NOT NULL;--> statement-breakpoint
INSERT INTO "pdf_objects" ("object_key", "sha256")
SELECT "object_key", "sha256" FROM "print_jobs" WHERE "file_deleted_at" IS NULL ORDER BY "seq"
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "pdf_objects" ("object_key")
SELECT "object_key" FROM "api_uploads" UNION ALL SELECT "object_key" FROM "print_jobs" WHERE "file_deleted_at" IS NULL
ON CONFLICT DO NOTHING;--> statement-breakpoint
CREATE INDEX "upload_object_key" ON "api_uploads" USING btree ("object_key");
