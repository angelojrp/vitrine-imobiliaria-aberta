CREATE TABLE "site_reads" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "site_reads_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"site_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"result" text NOT NULL,
	"http_status" integer,
	"offers_seen" integer,
	"offers_upserted" integer,
	"offers_removed" integer,
	"offers_rejected" integer,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text
);
--> statement-breakpoint
ALTER TABLE "site_reads" ADD CONSTRAINT "site_reads_site_id_site_connections_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."site_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "site_reads_site_id_idx" ON "site_reads" USING btree ("site_id","started_at");--> statement-breakpoint
CREATE INDEX "site_reads_started_at_idx" ON "site_reads" USING btree ("started_at");