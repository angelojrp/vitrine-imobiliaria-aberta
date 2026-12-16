CREATE TABLE "offers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"site_id" uuid NOT NULL,
	"offer_id" text NOT NULL,
	"property_id" text NOT NULL,
	"slug" text NOT NULL,
	"status" text NOT NULL,
	"removed_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"city_code" integer,
	"state" char(2),
	"type" text NOT NULL,
	"purpose" text NOT NULL,
	"price_cents" bigint,
	"published_at" timestamp with time zone,
	"availability_checked_at" timestamp with time zone,
	"source_updated_at" timestamp with time zone,
	"payload_hash" text,
	"feed_version" text,
	"payload" jsonb,
	"search_vector" "tsvector",
	"search_terms" text,
	CONSTRAINT "offers_status_check" CHECK ("offers"."status" in ('active', 'removed')),
	CONSTRAINT "offers_type_check" CHECK ("offers"."type" in ('house', 'apartment', 'land', 'commercial', 'rural')),
	CONSTRAINT "offers_purpose_check" CHECK ("offers"."purpose" in ('sale', 'rent')),
	CONSTRAINT "offers_price_check" CHECK ("offers"."price_cents" is null or "offers"."price_cents" >= 0),
	CONSTRAINT "offers_payload_hash_check" CHECK ("offers"."payload_hash" is null or "offers"."payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "offers_marker_check" CHECK (("offers"."status" = 'active' and "offers"."removed_at" is null and "offers"."payload" is not null and "offers"."price_cents" is not null and "offers"."payload_hash" is not null and "offers"."search_vector" is not null and "offers"."search_terms" is not null)
        or ("offers"."status" = 'removed' and "offers"."removed_at" is not null and "offers"."payload" is null and "offers"."price_cents" is null and "offers"."payload_hash" is null and "offers"."search_vector" is null and "offers"."search_terms" is null))
);
--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_site_id_site_connections_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."site_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_city_code_municipalities_code_fk" FOREIGN KEY ("city_code") REFERENCES "public"."municipalities"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "offers_site_offer_key" ON "offers" USING btree ("site_id","offer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "offers_slug_key" ON "offers" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "offers_filter_idx" ON "offers" USING btree ("status","city_code","type","purpose","price_cents");--> statement-breakpoint
CREATE INDEX "offers_updated_idx" ON "offers" USING btree ("status","source_updated_at","id");--> statement-breakpoint
CREATE INDEX "offers_site_status_idx" ON "offers" USING btree ("site_id","status");--> statement-breakpoint
CREATE INDEX "offers_removed_at_idx" ON "offers" USING btree ("removed_at");--> statement-breakpoint
CREATE INDEX "offers_search_vector_idx" ON "offers" USING gin ("search_vector");--> statement-breakpoint
CREATE INDEX "offers_search_terms_idx" ON "offers" USING gin ("search_terms" gin_trgm_ops);