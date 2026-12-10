CREATE TABLE "connection_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"session_hash" text NOT NULL,
	"state" text NOT NULL,
	"code_verifier_ciphertext" text NOT NULL,
	"site_origin" text NOT NULL,
	"installation_metadata" jsonb NOT NULL,
	"terms_version" text NOT NULL,
	"terms_accepted_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "site_connections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"base_url" text NOT NULL,
	"notes" text,
	"status" text NOT NULL,
	"status_message" text,
	"status_changed_at" timestamp with time zone NOT NULL,
	"key_ciphertext" text,
	"key_last4" text,
	"key_version" integer DEFAULT 1 NOT NULL,
	"connection_token_hash" text NOT NULL,
	"feed_endpoint" text NOT NULL,
	"revocation_endpoint" text NOT NULL,
	"revocation_pending" boolean DEFAULT false NOT NULL,
	"revocation_attempts" integer DEFAULT 0 NOT NULL,
	"advertiser" jsonb,
	"terms_version" text NOT NULL,
	"terms_accepted_at" timestamp with time zone NOT NULL,
	"connected_at" timestamp with time zone NOT NULL,
	"reconnected_at" timestamp with time zone,
	"next_read_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"last_read_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_result" text,
	"last_error" text,
	"offer_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_connections_status_check" CHECK ("site_connections"."status" in ('pending', 'approved', 'suspended', 'rejected', 'ended')),
	CONSTRAINT "site_connections_status_message_check" CHECK ("site_connections"."status_message" is null or char_length("site_connections"."status_message") between 1 and 500),
	CONSTRAINT "site_connections_token_hash_check" CHECK ("site_connections"."connection_token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "site_connections_key_check" CHECK (("site_connections"."key_ciphertext" is null) = ("site_connections"."key_last4" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "connection_requests_session_hash_key" ON "connection_requests" USING btree ("session_hash");--> statement-breakpoint
CREATE INDEX "connection_requests_expires_at_idx" ON "connection_requests" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "site_connections_base_url_key" ON "site_connections" USING btree ("base_url");--> statement-breakpoint
CREATE UNIQUE INDEX "site_connections_connection_token_hash_key" ON "site_connections" USING btree ("connection_token_hash");--> statement-breakpoint
CREATE INDEX "site_connections_status_next_read_at_idx" ON "site_connections" USING btree ("status","next_read_at");