ALTER TABLE "print_jobs" ADD COLUMN "file_name" text;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD COLUMN "file_deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "api_uploads" ADD COLUMN "file_name" text;--> statement-breakpoint
CREATE INDEX "job_object_key" ON "print_jobs" USING btree ("object_key");