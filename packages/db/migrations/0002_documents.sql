CREATE TYPE "public"."doc_kind" AS ENUM('north_star', 'design', 'spec', 'adr', 'note');--> statement-breakpoint
CREATE TYPE "public"."doc_status" AS ENUM('draft', 'accepted', 'superseded');--> statement-breakpoint
CREATE TABLE "document_revisions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"document_id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"author" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"kind" "doc_kind" DEFAULT 'note' NOT NULL,
	"body" text NOT NULL,
	"status" "doc_status" DEFAULT 'draft' NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "document_revisions" ADD CONSTRAINT "document_revisions_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_revisions_doc_idx" ON "document_revisions" USING btree ("document_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "documents_app_slug_uq" ON "documents" USING btree ("app_id","slug");--> statement-breakpoint
CREATE INDEX "documents_app_kind_idx" ON "documents" USING btree ("app_id","kind");