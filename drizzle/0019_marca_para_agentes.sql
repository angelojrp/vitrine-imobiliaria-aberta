ALTER TABLE "offers" ADD COLUMN "share_with_agents" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "site_connections" ADD COLUMN "agents_authorized" boolean;