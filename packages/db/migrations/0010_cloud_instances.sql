CREATE TYPE "public"."cloud_instance_state" AS ENUM('running', 'stopped', 'terminated');--> statement-breakpoint
CREATE TABLE "cloud_instances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" text NOT NULL,
	"name" text,
	"instance_type" text NOT NULL,
	"usd_per_hour" double precision NOT NULL,
	"region" text,
	"state" "cloud_instance_state" DEFAULT 'running' NOT NULL,
	"auto_stop_at" timestamp with time zone NOT NULL,
	"launched_by" text NOT NULL,
	"launched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"stopped_at" timestamp with time zone,
	"sandbox" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cloud_instances_instance_id_uq" ON "cloud_instances" USING btree ("instance_id");--> statement-breakpoint
CREATE INDEX "cloud_instances_state_idx" ON "cloud_instances" USING btree ("state","auto_stop_at");