CREATE TABLE "offer_photos" (
	"id" uuid PRIMARY KEY NOT NULL,
	"site_id" uuid NOT NULL,
	"offer_id" uuid,
	"source_hash" text NOT NULL,
	"position" integer NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_error" text,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"copied_at" timestamp with time zone,
	CONSTRAINT "offer_photos_status_check" CHECK ("offer_photos"."status" in ('pending', 'copied', 'failed')),
	CONSTRAINT "offer_photos_source_hash_check" CHECK ("offer_photos"."source_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "offer_photos_attempts_check" CHECK ("offer_photos"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "offers" ADD COLUMN "photos_ready_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "offer_photos" ADD CONSTRAINT "offer_photos_offer_id_offers_id_fk" FOREIGN KEY ("offer_id") REFERENCES "public"."offers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "offer_photos_offer_source_key" ON "offer_photos" USING btree ("offer_id","source_hash");--> statement-breakpoint
CREATE INDEX "offer_photos_site_status_idx" ON "offer_photos" USING btree ("site_id","status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "offer_photos_orphan_idx" ON "offer_photos" USING btree ("id") WHERE "offer_photos"."offer_id" is null;