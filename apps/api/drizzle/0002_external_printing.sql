CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"protocol" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text,
	"suffix" text NOT NULL,
	"enabled" boolean NOT NULL,
	"printer_ids" uuid[] NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "api_keys_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "api_key_protocol" CHECK ("api_keys"."protocol" in ('http', 'mcp')),
	CONSTRAINT "api_key_validity" CHECK ("api_keys"."expires_at" > "api_keys"."starts_at"),
	CONSTRAINT "api_key_printers" CHECK (cardinality("api_keys"."printer_ids") > 0)
);
--> statement-breakpoint
CREATE TABLE "api_uploads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"api_key_id" uuid NOT NULL,
	"bytes" integer NOT NULL,
	"pages" integer NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() + interval '24 hours' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "print_jobs" DROP CONSTRAINT "print_jobs_state_check";--> statement-breakpoint
ALTER TABLE "print_jobs" ALTER COLUMN "access" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD COLUMN "api_key_id" uuid;--> statement-breakpoint
ALTER TABLE "api_uploads" ADD CONSTRAINT "api_uploads_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "upload_expiry" ON "api_uploads" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_owner" CHECK (num_nonnulls("print_jobs"."access", "print_jobs"."api_key_id") = 1);--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_state_check" CHECK ("print_jobs"."state" in ('queued','leased','printing','review','completed','failed','cancelled'));