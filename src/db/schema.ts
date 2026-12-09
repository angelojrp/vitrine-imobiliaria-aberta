import { char, index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/** UFs do IBGE (ADR-005). Carregadas por migração a partir de data/ibge/. */
export const states = pgTable("states", {
  code: integer("code").primaryKey(),
  abbr: char("abbr", { length: 2 }).notNull().unique(),
  name: text("name").notNull(),
});

/**
 * Municípios do IBGE (ADR-005). `slug` é estável depois de publicado; `name_key` é o
 * nome em minúsculas, sem acentos e sem pontuação, usado na resolução do município.
 */
export const municipalities = pgTable(
  "municipalities",
  {
    code: integer("code").primaryKey(),
    name: text("name").notNull(),
    state: char("state", { length: 2 })
      .notNull()
      .references(() => states.abbr),
    slug: text("slug").notNull(),
    nameKey: text("name_key").notNull(),
  },
  (t) => [
    uniqueIndex("municipalities_state_slug_key").on(t.state, t.slug),
    index("municipalities_name_key_idx").on(t.nameKey, t.state),
  ],
);

/** Batimento e última limpeza de cada worker (healthcheck do worker e painel). */
export const workerState = pgTable("worker_state", {
  workerId: text("worker_id").primaryKey(),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).notNull(),
  lastHousekeepingAt: timestamp("last_housekeeping_at", { withTimezone: true }),
});
