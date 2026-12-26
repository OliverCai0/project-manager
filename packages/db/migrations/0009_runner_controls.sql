CREATE TABLE "runner_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"runner_id" uuid NOT NULL,
	"type" text NOT NULL,
	"message" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "draining" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "pending_command" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "pending_command_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "pending_command_by" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "last_command" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "last_command_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "last_command_by" text;--> statement-breakpoint
ALTER TABLE "runner_events" ADD CONSTRAINT "runner_events_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runner_events_runner_idx" ON "runner_events" USING btree ("runner_id","id");