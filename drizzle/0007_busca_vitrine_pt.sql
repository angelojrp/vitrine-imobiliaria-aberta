-- Configuração da busca textual em português (ADR-001, item 7): cópia da portuguese
-- com o dicionário unaccent antes do radical, para entender plurais e ignorar acentos.
-- O search_vector e o search_terms das ofertas são calculados na gravação com ela
-- (src/offers/store.ts), nunca como coluna gerada (a unaccent não é imutável).
CREATE TEXT SEARCH CONFIGURATION public.vitrine_pt (COPY = pg_catalog.portuguese);
--> statement-breakpoint
ALTER TEXT SEARCH CONFIGURATION public.vitrine_pt
  ALTER MAPPING FOR hword, hword_part, word
  WITH public.unaccent, pg_catalog.portuguese_stem;
