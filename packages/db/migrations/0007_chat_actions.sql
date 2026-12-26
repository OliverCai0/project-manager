CREATE TYPE "public"."chat_action_status" AS ENUM('proposed', 'executed', 'rejected');--> statement-breakpoint
CREATE TABLE "chat_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"thread_id" uuid NOT NULL,
	"message_id" bigint NOT NULL,
	"action" jsonb NOT NULL,
	"status" "chat_action_status" DEFAULT 'proposed' NOT NULL,
	"result_ref" text,
	"result_summary" text,
	"executed_by" text,
	"executed_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chat_actions" ADD CONSTRAINT "chat_actions_thread_id_chat_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."chat_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_actions" ADD CONSTRAINT "chat_actions_message_id_chat_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."chat_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_actions_thread_idx" ON "chat_actions" USING btree ("thread_id","id");--> statement-breakpoint
CREATE INDEX "chat_actions_message_idx" ON "chat_actions" USING btree ("message_id");