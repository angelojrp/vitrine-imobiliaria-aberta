-- Extensões da busca textual (ADR-001, item 7). Acompanham o PostgreSQL e podem ser
-- criadas pelo dono do banco.
CREATE EXTENSION IF NOT EXISTS unaccent;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
