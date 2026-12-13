CREATE TABLE "adhesion_term_draft" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"body" text NOT NULL,
	"revision" uuid NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "adhesion_term_draft_single_check" CHECK ("adhesion_term_draft"."id" = 1),
	CONSTRAINT "adhesion_term_draft_body_check" CHECK (char_length("adhesion_term_draft"."body") between 1 and 50000)
);
--> statement-breakpoint
CREATE TABLE "adhesion_terms" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "adhesion_terms_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"version" text NOT NULL,
	"body" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"published_by" uuid,
	CONSTRAINT "adhesion_terms_version_check" CHECK ("adhesion_terms"."version" ~ '^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$'),
	CONSTRAINT "adhesion_terms_body_check" CHECK (char_length("adhesion_terms"."body") between 1 and 50000)
);
--> statement-breakpoint
ALTER TABLE "adhesion_term_draft" ADD CONSTRAINT "adhesion_term_draft_updated_by_accounts_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "adhesion_terms" ADD CONSTRAINT "adhesion_terms_published_by_accounts_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "adhesion_terms_version_key" ON "adhesion_terms" USING btree ("version");