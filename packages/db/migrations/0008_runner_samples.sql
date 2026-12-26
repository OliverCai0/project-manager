CREATE TABLE "runner_samples" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"runner_id" uuid NOT NULL,
	"available_memory_bytes" bigint,
	"swap_used_bytes" bigint,
	"load_avg_1" double precision,
	"cpu_count" integer,
	"active_runs" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "available_memory_bytes" bigint;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "swap_used_bytes" bigint;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "load_avg_1" double precision;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "load_avg_5" double precision;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "load_avg_15" double precision;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "cpu_count" integer;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "active_runs_count" integer;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "last_preflight_problem" text;--> statement-breakpoint
ALTER TABLE "runner_samples" ADD CONSTRAINT "runner_samples_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runner_samples_runner_idx" ON "runner_samples" USING btree ("runner_id","created_at");--> statement-breakpoint
CREATE INDEX "runner_samples_created_idx" ON "runner_samples" USING btree ("created_at");