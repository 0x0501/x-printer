CREATE TABLE "access_codes" (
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
CREATE TABLE "devices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"remark" text NOT NULL,
	"client_id" text,
	"deleted_at" timestamp with time zone,
	"token_hash" text,
	"token_version" integer DEFAULT 1 NOT NULL,
	"seen" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "device_diagnostics" (
	"device_id" uuid NOT NULL,
	"event_id" text NOT NULL,
	"code" text NOT NULL,
	"job" text,
	"status" integer,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_event_key" UNIQUE("device_id","event_id")
);
--> statement-breakpoint
CREATE TABLE "print_jobs" (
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
	"failures" integer DEFAULT 0 NOT NULL,
	"reprint" integer DEFAULT 0 NOT NULL,
	"lease" uuid,
	"deadline" timestamp with time zone,
	"lease_limit" timestamp with time zone,
	"device_id" uuid NOT NULL,
	"printer" text NOT NULL,
	"target" uuid NOT NULL,
	"destination" text NOT NULL,
	"detail" text,
	"client" jsonb NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "print_jobs_id_key" UNIQUE("id"),
	CONSTRAINT "print_jobs_submission_key" UNIQUE("submission"),
	CONSTRAINT "print_jobs_pages_check" CHECK ("print_jobs"."pages" between 1 and 200),
	CONSTRAINT "print_jobs_state_check" CHECK ("print_jobs"."state" in ('queued','leased','printing','review','completed','failed'))
);
--> statement-breakpoint
CREATE TABLE "printers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"device_id" uuid NOT NULL,
	"local_name" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"ready" boolean NOT NULL,
	"fault" text,
	"color" boolean NOT NULL,
	"duplex" boolean NOT NULL,
	"seen" timestamp with time zone NOT NULL,
	"timeout_seconds" integer DEFAULT 45 NOT NULL,
	CONSTRAINT "printers_device_id_local_name_key" UNIQUE("device_id","local_name"),
	CONSTRAINT "printers_timeout_seconds_check" CHECK ("printers"."timeout_seconds" between 20 and 3600),
	CONSTRAINT "printer_name_required" CHECK (length(trim("printers"."name")) > 0)
);
--> statement-breakpoint
CREATE TABLE "account" (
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
CREATE TABLE "session" (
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
CREATE TABLE "user" (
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
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expiresAt" timestamp with time zone NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "access_codes" ADD CONSTRAINT "access_codes_printer_id_fkey" FOREIGN KEY ("printer_id") REFERENCES "public"."printers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_diagnostics" ADD CONSTRAINT "device_diagnostics_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_access_fkey" FOREIGN KEY ("access") REFERENCES "public"."access_codes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_device_fkey" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_target_fkey" FOREIGN KEY ("target") REFERENCES "public"."printers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "printers" ADD CONSTRAINT "printers_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "active_device_remarks" ON "devices" USING btree ("remark") WHERE "devices"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "device_token_hash" ON "devices" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "diagnostic_received" ON "device_diagnostics" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "device_received" ON "device_diagnostics" USING btree ("device_id","received_at");--> statement-breakpoint
CREATE INDEX "print_fifo" ON "print_jobs" USING btree ("seq") WHERE "print_jobs"."state" in ('queued','leased','printing','review');--> statement-breakpoint
CREATE INDEX "device_fifo" ON "print_jobs" USING btree ("device_id","seq") WHERE "print_jobs"."state" in ('queued','leased','printing','review');--> statement-breakpoint
CREATE INDEX "printer_fifo" ON "print_jobs" USING btree ("target","seq") WHERE "print_jobs"."state" in ('queued','leased','printing','review');--> statement-breakpoint
CREATE UNIQUE INDEX "one_active_per_printer" ON "print_jobs" USING btree ("target") WHERE "print_jobs"."state" in ('leased','printing','review');--> statement-breakpoint
CREATE UNIQUE INDEX "public_printer_names" ON "printers" USING btree (lower("name")) WHERE "printers"."enabled";--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" USING btree ("userId");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" USING btree ("userId");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");