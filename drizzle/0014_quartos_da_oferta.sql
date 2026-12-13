ALTER TABLE "offers" ADD COLUMN "bedrooms" integer;--> statement-breakpoint
-- Preenche o que já está gravado: a oferta que não muda no feed não é regravada. O limite é
-- o MAX_BEDROOMS de src/feed/contract.ts; o marcador (payload nulo) fica como está.
UPDATE "offers" SET "bedrooms" = LEAST(("payload" #>> '{property,bedrooms}')::numeric, 32767)
WHERE jsonb_typeof("payload" #> '{property,bedrooms}') = 'number';
