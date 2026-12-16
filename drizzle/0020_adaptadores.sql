ALTER TABLE "site_connections" ALTER COLUMN "connection_token_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "site_connections" ALTER COLUMN "revocation_endpoint" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "site_connections" ADD COLUMN "kind" text DEFAULT 'oauth' NOT NULL;--> statement-breakpoint
ALTER TABLE "site_connections" ADD COLUMN "authorization_note" text;--> statement-breakpoint
ALTER TABLE "site_connections" ADD CONSTRAINT "site_connections_kind_check" CHECK ("site_connections"."kind" in ('oauth', 'adapter'));--> statement-breakpoint
ALTER TABLE "site_connections" ADD CONSTRAINT "site_connections_oauth_check" CHECK ("site_connections"."kind" <> 'oauth' or ("site_connections"."connection_token_hash" is not null and "site_connections"."revocation_endpoint" is not null));--> statement-breakpoint
ALTER TABLE "site_connections" ADD CONSTRAINT "site_connections_authorization_note_check" CHECK ("site_connections"."authorization_note" is null or char_length("site_connections"."authorization_note") between 1 and 500);