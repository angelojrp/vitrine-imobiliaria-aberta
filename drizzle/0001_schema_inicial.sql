CREATE TABLE "municipalities" (
	"code" integer PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"state" char(2) NOT NULL,
	"slug" text NOT NULL,
	"name_key" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "states" (
	"code" integer PRIMARY KEY NOT NULL,
	"abbr" char(2) NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "states_abbr_unique" UNIQUE("abbr")
);
--> statement-breakpoint
CREATE TABLE "worker_state" (
	"worker_id" text PRIMARY KEY NOT NULL,
	"heartbeat_at" timestamp with time zone NOT NULL,
	"last_housekeeping_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "municipalities" ADD CONSTRAINT "municipalities_state_states_abbr_fk" FOREIGN KEY ("state") REFERENCES "public"."states"("abbr") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "municipalities_state_slug_key" ON "municipalities" USING btree ("state","slug");--> statement-breakpoint
CREATE INDEX "municipalities_name_key_idx" ON "municipalities" USING btree ("name_key","state");