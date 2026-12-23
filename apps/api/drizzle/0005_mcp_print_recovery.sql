ALTER TABLE "print_jobs" ADD COLUMN "request_id" uuid;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD COLUMN "request_hash" text;--> statement-breakpoint
CREATE INDEX "api_job_history" ON "print_jobs" USING btree ("api_key_id","seq") WHERE "print_jobs"."api_key_id" is not null;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_api_request_key" UNIQUE("api_key_id","request_id");