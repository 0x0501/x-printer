CREATE TABLE "job_events" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"state" text NOT NULL,
	"attempt" integer NOT NULL,
	"source" text NOT NULL,
	"reason" text,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "job_events" ADD CONSTRAINT "job_events_job_id_print_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."print_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_event_history" ON "job_events" USING btree ("job_id","seq");--> statement-breakpoint
INSERT INTO job_events (job_id, state, attempt, source, at)
SELECT id, 'queued', 0, 'submission', created_at FROM print_jobs;
--> statement-breakpoint
-- Older rows retain only the latest state. Label snapshots so that migration
-- time cannot be mistaken for the time of a live transition.
INSERT INTO job_events (job_id, state, attempt, source, reason, at)
SELECT id, state, attempt, 'snapshot',
  CASE WHEN detail IN ('paper_out','paper_jam','offline','attention','lease_timeout',
    'capability','invalid_pdf','reconciliation','download','approval','printing') THEN detail END,
  coalesce(finished_at, clock_timestamp())
FROM print_jobs WHERE state <> 'queued' OR attempt > 0;
