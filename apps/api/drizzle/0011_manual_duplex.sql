ALTER TABLE "print_jobs" DROP CONSTRAINT "print_jobs_state_check";--> statement-breakpoint
DROP INDEX "print_fifo";--> statement-breakpoint
DROP INDEX "device_fifo";--> statement-breakpoint
DROP INDEX "printer_fifo";--> statement-breakpoint
DROP INDEX "one_active_per_printer";--> statement-breakpoint
ALTER TABLE "print_jobs" ADD COLUMN "front_key" text;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD COLUMN "back_key" text;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD COLUMN "back_side" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "job_front_key" ON "print_jobs" USING btree ("front_key") WHERE "print_jobs"."front_key" is not null;--> statement-breakpoint
CREATE INDEX "job_back_key" ON "print_jobs" USING btree ("back_key") WHERE "print_jobs"."back_key" is not null;--> statement-breakpoint
CREATE INDEX "print_fifo" ON "print_jobs" USING btree ("seq") WHERE "print_jobs"."state" in ('queued','leased','printing','review','awaiting_reload');--> statement-breakpoint
CREATE INDEX "device_fifo" ON "print_jobs" USING btree ("device_id","seq") WHERE "print_jobs"."state" in ('queued','leased','printing','review','awaiting_reload');--> statement-breakpoint
CREATE INDEX "printer_fifo" ON "print_jobs" USING btree ("target","seq") WHERE "print_jobs"."state" in ('queued','leased','printing','review','awaiting_reload');--> statement-breakpoint
CREATE UNIQUE INDEX "one_active_per_printer" ON "print_jobs" USING btree ("target") WHERE "print_jobs"."state" in ('leased','printing','review','awaiting_reload');--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_passes" CHECK (
      ("print_jobs"."front_key" is null) = ("print_jobs"."back_key" is null)
      and (not "print_jobs"."back_side" or "print_jobs"."back_key" is not null)
      and ("print_jobs"."state" <> 'awaiting_reload' or ("print_jobs"."front_key" is not null and not "print_jobs"."back_side"))
    );--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_state_check" CHECK ("print_jobs"."state" in ('queued','leased','printing','review','awaiting_reload','completed','failed','cancelled'));