ALTER TABLE "offers" ADD COLUMN "photos_settled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "site_connections" ADD COLUMN "photos_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_connections" ADD COLUMN "photos_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_connections" ADD COLUMN "photos_failures" integer DEFAULT 0 NOT NULL;
