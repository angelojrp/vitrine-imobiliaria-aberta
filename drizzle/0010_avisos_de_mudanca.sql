CREATE TABLE "change_notices" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "change_notices_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"site_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"type" text NOT NULL,
	"offer_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"repeats" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"processed_at" timestamp with time zone,
	"result" text,
	CONSTRAINT "change_notices_type_check" CHECK ("change_notices"."type" in ('offers.changed', 'advertiser.changed', 'catalog.reset', 'connection.revoked')),
	CONSTRAINT "change_notices_offer_ids_check" CHECK (case when "change_notices"."type" = 'offers.changed' then cardinality("change_notices"."offer_ids") between 1 and 100 else cardinality("change_notices"."offer_ids") = 0 end),
	CONSTRAINT "change_notices_result_check" CHECK (("change_notices"."processed_at" is null) = ("change_notices"."result" is null) and ("change_notices"."result" is null or "change_notices"."result" in ('done', 'covered', 'gave_up', 'not_confirmed', 'connection_closed', 'reconnected')))
);
--> statement-breakpoint
ALTER TABLE "site_connections" ADD COLUMN "retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_reads" ADD COLUMN "lookups" integer;--> statement-breakpoint
ALTER TABLE "change_notices" ADD CONSTRAINT "change_notices_site_id_site_connections_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."site_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "change_notices_site_event_key" ON "change_notices" USING btree ("site_id","event_id");--> statement-breakpoint
CREATE INDEX "change_notices_pending_idx" ON "change_notices" USING btree ("site_id","received_at") WHERE "change_notices"."processed_at" is null;--> statement-breakpoint
CREATE INDEX "change_notices_received_at_idx" ON "change_notices" USING btree ("received_at");