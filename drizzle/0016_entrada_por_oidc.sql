ALTER TABLE "accounts" DROP CONSTRAINT "accounts_active_check";--> statement-breakpoint
ALTER TABLE "sessions" DROP CONSTRAINT "sessions_stage_check";--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "oidc_issuer" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "oidc_subject" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "role_source" text DEFAULT 'panel' NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "totp_secret_ciphertext" text;--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_oidc_identity_key" ON "accounts" USING btree ("oidc_issuer","oidc_subject");--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_role_source_check" CHECK ("accounts"."role_source" in ('panel', 'claim'));--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_oidc_identity_check" CHECK (("accounts"."oidc_issuer" is null) = ("accounts"."oidc_subject" is null) and ("accounts"."oidc_subject" is null or char_length("accounts"."oidc_subject") between 1 and 255));--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_active_check" CHECK ("accounts"."status" <> 'active' or ("accounts"."activated_at" is not null and ("accounts"."oidc_subject" is not null or ("accounts"."password_hash" is not null and "accounts"."totp_secret_ciphertext" is not null))));--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_totp_setup_check" CHECK (("sessions"."stage" = 'totp_setup') = ("sessions"."totp_secret_ciphertext" is not null));--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_stage_check" CHECK ("sessions"."stage" in ('totp', 'totp_setup', 'active'));