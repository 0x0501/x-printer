CREATE TABLE IF NOT EXISTS "access_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"printer_id" uuid,
	"color_mode" text DEFAULT 'both' NOT NULL,
	CONSTRAINT "access_codes_check" CHECK ("access_codes"."expires_at" > "access_codes"."starts_at"),
	CONSTRAINT "access_codes_color_mode_check" CHECK ("access_codes"."color_mode" in ('both', 'mono', 'color'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "devices" (
	"id" text PRIMARY KEY NOT NULL,
	"remark" text NOT NULL,
	"client_id" text,
	"deleted_at" timestamp with time zone,
	"token_hash" text,
	"token_version" integer DEFAULT 0 NOT NULL,
	"enabled" boolean NOT NULL,
	"printers" jsonb NOT NULL,
	"seen" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "print_jobs" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" text NOT NULL,
	"access" uuid NOT NULL,
	"submission" uuid NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"settings" jsonb NOT NULL,
	"pages" integer NOT NULL,
	"state" text NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"lease" uuid,
	"deadline" timestamp with time zone,
	"lease_limit" timestamp with time zone,
	"device_id" text,
	"printer" text,
	"target" uuid,
	"destination" text,
	"detail" text,
	"client" jsonb,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "print_jobs_id_key" UNIQUE("id"),
	CONSTRAINT "print_jobs_submission_key" UNIQUE("submission"),
	CONSTRAINT "print_jobs_pages_check" CHECK ("print_jobs"."pages" between 1 and 200),
	CONSTRAINT "print_jobs_state_check" CHECK ("print_jobs"."state" in ('queued','leased','printing','review','completed','failed'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "printers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"device_id" text NOT NULL,
	"local_name" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"ready" boolean NOT NULL,
	"color" boolean NOT NULL,
	"duplex" boolean NOT NULL,
	"seen" timestamp with time zone NOT NULL,
	"timeout_seconds" integer DEFAULT 45 NOT NULL,
	CONSTRAINT "printers_device_id_local_name_key" UNIQUE("device_id","local_name"),
	CONSTRAINT "printers_timeout_seconds_check" CHECK ("printers"."timeout_seconds" between 20 and 3600),
	CONSTRAINT "printers_check" CHECK (not "printers"."enabled" or length(trim("printers"."name")) > 0)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "account" (
	"id" text PRIMARY KEY NOT NULL,
	"accountId" text NOT NULL,
	"providerId" text NOT NULL,
	"userId" text NOT NULL,
	"accessToken" text,
	"refreshToken" text,
	"idToken" text,
	"accessTokenExpiresAt" timestamp with time zone,
	"refreshTokenExpiresAt" timestamp with time zone,
	"scope" text,
	"password" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone NOT NULL,
	"ipAddress" text,
	"userAgent" text,
	"userId" text NOT NULL,
	"impersonatedBy" text,
	CONSTRAINT "session_token_key" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"emailVerified" boolean NOT NULL,
	"image" text,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	"username" text,
	"displayUsername" text,
	"role" text,
	"banned" boolean,
	"banReason" text,
	"banExpires" timestamp with time zone,
	CONSTRAINT "user_email_key" UNIQUE("email"),
	CONSTRAINT "user_username_key" UNIQUE("username")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "devices"
	ALTER COLUMN "seen" DROP NOT NULL,
	ADD COLUMN IF NOT EXISTS "token_hash" text,
	ADD COLUMN IF NOT EXISTS "token_version" integer DEFAULT 0 NOT NULL,
	ADD COLUMN IF NOT EXISTS "remark" text,
	ADD COLUMN IF NOT EXISTS "client_id" text,
	ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "devices" SET "remark"="id", "client_id"="id" WHERE "remark" IS NULL;
--> statement-breakpoint
ALTER TABLE "devices" ALTER COLUMN "remark" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "access_codes"
	ADD COLUMN IF NOT EXISTS "printer_id" uuid,
	ADD COLUMN IF NOT EXISTS "color_mode" text DEFAULT 'both' NOT NULL CHECK ("color_mode" in ('both', 'mono', 'color')),
	ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "print_jobs"
	ADD COLUMN IF NOT EXISTS "lease_limit" timestamp with time zone,
	ADD COLUMN IF NOT EXISTS "target" uuid,
	ADD COLUMN IF NOT EXISTS "destination" text,
	ADD COLUMN IF NOT EXISTS "client" jsonb,
	ADD COLUMN IF NOT EXISTS "finished_at" timestamp with time zone;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='access_codes'::regclass AND conname='access_codes_printer_id_fkey') THEN
		ALTER TABLE "access_codes" ADD CONSTRAINT "access_codes_printer_id_fkey" FOREIGN KEY ("printer_id") REFERENCES "public"."printers"("id") ON DELETE restrict ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='print_jobs'::regclass AND conname='print_jobs_access_fkey') THEN
		ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_access_fkey" FOREIGN KEY ("access") REFERENCES "public"."access_codes"("id") ON DELETE no action ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='print_jobs'::regclass AND conname='print_jobs_target_fkey') THEN
		ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_target_fkey" FOREIGN KEY ("target") REFERENCES "public"."printers"("id") ON DELETE no action ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='printers'::regclass AND conname='printers_device_id_fkey') THEN
		ALTER TABLE "printers" ADD CONSTRAINT "printers_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='account'::regclass AND conname='account_userId_fkey') THEN
		ALTER TABLE "account" ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
	IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='session'::regclass AND conname='session_userId_fkey') THEN
		ALTER TABLE "session" ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DROP INDEX IF EXISTS single_active_job;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "active_device_remarks" ON "devices" USING btree ("remark") WHERE "devices"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "device_token_hash" ON "devices" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "print_fifo" ON "print_jobs" USING btree ("seq") WHERE "print_jobs"."state" in ('queued','leased','printing','review');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "device_fifo" ON "print_jobs" USING btree ("device_id","seq") WHERE "print_jobs"."state" in ('queued','leased','printing','review');--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "one_active_per_client" ON "print_jobs" USING btree ("device_id") WHERE "print_jobs"."state" in ('leased','printing','review');--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "public_printer_names" ON "printers" USING btree (lower("name")) WHERE "printers"."enabled";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account" USING btree ("userId");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session" USING btree ("userId");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" USING btree ("identifier");
