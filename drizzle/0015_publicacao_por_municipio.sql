CREATE TABLE "offer_publication" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"mode" text DEFAULT 'all' NOT NULL,
	"threshold_advertisers" integer DEFAULT 3 NOT NULL,
	"threshold_offers" integer DEFAULT 20 NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "offer_publication_single_check" CHECK ("offer_publication"."id" = 1),
	CONSTRAINT "offer_publication_mode_check" CHECK ("offer_publication"."mode" in ('all', 'released')),
	CONSTRAINT "offer_publication_threshold_check" CHECK ("offer_publication"."threshold_advertisers" between 1 and 1000 and "offer_publication"."threshold_offers" between 1 and 100000)
);
--> statement-breakpoint
CREATE TABLE "released_cities" (
	"city_code" integer PRIMARY KEY NOT NULL,
	"released_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "released_cities" ADD CONSTRAINT "released_cities_city_code_municipalities_code_fk" FOREIGN KEY ("city_code") REFERENCES "public"."municipalities"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- A linha única do modo e do limite (ADR-013). O padrão, 'all', mantém tudo como antes.
INSERT INTO "offer_publication" ("id") VALUES (1);
