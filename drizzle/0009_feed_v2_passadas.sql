ALTER TABLE "offers" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_reads" ADD COLUMN "kind" text DEFAULT 'full' NOT NULL;--> statement-breakpoint
ALTER TABLE "site_reads" ADD COLUMN "pages" integer;--> statement-breakpoint
ALTER TABLE "site_reads" ADD CONSTRAINT "site_reads_kind_check" CHECK ("site_reads"."kind" in ('full', 'notices'));