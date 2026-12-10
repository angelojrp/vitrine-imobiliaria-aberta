import { sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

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

/** Estados da conexão de um site (protocolo de marketplace v1, ADR-008, item 6). */
export const CONNECTION_STATUSES = [
  "pending",
  "approved",
  "suspended",
  "rejected",
  "ended",
] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/**
 * Um site = uma conexão por origem (ADR-008, item 4): identidade, estado, credenciais,
 * termo e fila de leitura (ADR-001, item 4). `base_url` é a origem do site e o
 * `issuer` da instalação. A chave do feed fica cifrada (AAD `site:<id>`) e o
 * `connection_token`, só como SHA-256.
 */
export const siteConnections = pgTable(
  "site_connections",
  {
    id: uuid("id").primaryKey(),
    baseUrl: text("base_url").notNull(),
    notes: text("notes"),
    status: text("status").$type<ConnectionStatus>().notNull(),
    statusMessage: text("status_message"),
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull(),
    keyCiphertext: text("key_ciphertext"),
    keyLast4: text("key_last4"),
    keyVersion: integer("key_version").notNull().default(1),
    connectionTokenHash: text("connection_token_hash").notNull(),
    feedEndpoint: text("feed_endpoint").notNull(),
    revocationEndpoint: text("revocation_endpoint").notNull(),
    revocationPending: boolean("revocation_pending").notNull().default(false),
    revocationAttempts: integer("revocation_attempts").notNull().default(0),
    advertiser: jsonb("advertiser"),
    termsVersion: text("terms_version").notNull(),
    termsAcceptedAt: timestamp("terms_accepted_at", { withTimezone: true }).notNull(),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull(),
    reconnectedAt: timestamp("reconnected_at", { withTimezone: true }),
    nextReadAt: timestamp("next_read_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastReadAt: timestamp("last_read_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastResult: text("last_result"),
    lastError: text("last_error"),
    offerCount: integer("offer_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("site_connections_base_url_key").on(t.baseUrl),
    uniqueIndex("site_connections_connection_token_hash_key").on(t.connectionTokenHash),
    index("site_connections_status_next_read_at_idx").on(t.status, t.nextReadAt),
    check(
      "site_connections_status_check",
      sql`${t.status} in ('pending', 'approved', 'suspended', 'rejected', 'ended')`,
    ),
    check(
      "site_connections_status_message_check",
      sql`${t.statusMessage} is null or char_length(${t.statusMessage}) between 1 and 500`,
    ),
    check("site_connections_token_hash_check", sql`${t.connectionTokenHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "site_connections_key_check",
      sql`(${t.keyCiphertext} is null) = (${t.keyLast4} is null)`,
    ),
  ],
);

/**
 * Metadados da instalação conferidos no início da conexão (ADR-008, item 1), guardados
 * no pedido para a troca do código usar os mesmos endpoints.
 */
export interface StoredInstallationMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint: string;
  feed_endpoint: string;
}

/**
 * Pedidos de conexão em aberto (ADR-008, item 2): a sessão anônima de /conectar,
 * apontada por um cookie de uso único (só o SHA-256 dele fica aqui). Expiram em 10
 * minutos e são limpos pelo worker.
 */
export const connectionRequests = pgTable(
  "connection_requests",
  {
    id: uuid("id").primaryKey(),
    sessionHash: text("session_hash").notNull(),
    state: text("state").notNull(),
    codeVerifierCiphertext: text("code_verifier_ciphertext").notNull(),
    siteOrigin: text("site_origin").notNull(),
    installationMetadata: jsonb("installation_metadata")
      .$type<StoredInstallationMetadata>()
      .notNull(),
    termsVersion: text("terms_version").notNull(),
    termsAcceptedAt: timestamp("terms_accepted_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("connection_requests_session_hash_key").on(t.sessionHash),
    index("connection_requests_expires_at_idx").on(t.expiresAt),
  ],
);
