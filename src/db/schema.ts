import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  char,
  check,
  customType,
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

/**
 * Batimento, última limpeza e última conferência das fotos (ADR-011, item 9) de cada worker
 * (healthcheck do worker e painel).
 */
export const workerState = pgTable("worker_state", {
  workerId: text("worker_id").primaryKey(),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).notNull(),
  lastHousekeepingAt: timestamp("last_housekeeping_at", { withTimezone: true }),
  lastPhotoCheckAt: timestamp("last_photo_check_at", { withTimezone: true }),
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
 * Como a conexão nasceu: `oauth`, pelo consentimento do corretor no site dele (ADR-008), ou
 * `adapter`, por um adaptador que o admin cadastrou (ADR-017).
 */
export const CONNECTION_KINDS = ["oauth", "adapter"] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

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
    kind: text("kind").$type<ConnectionKind>().notNull().default("oauth"),
    baseUrl: text("base_url").notNull(),
    notes: text("notes"),
    // Só no adaptador: como o corretor autorizou, escrito por quem cadastrou (ADR-017, item 4).
    authorizationNote: text("authorization_note"),
    status: text("status").$type<ConnectionStatus>().notNull(),
    statusMessage: text("status_message"),
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull(),
    keyCiphertext: text("key_ciphertext"),
    keyLast4: text("key_last4"),
    keyVersion: integer("key_version").notNull().default(1),
    // Nulos no adaptador, que não consulta o status nem tem revogação (ADR-017, item 1).
    connectionTokenHash: text("connection_token_hash"),
    feedEndpoint: text("feed_endpoint").notNull(),
    revocationEndpoint: text("revocation_endpoint"),
    revocationPending: boolean("revocation_pending").notNull().default(false),
    revocationAttempts: integer("revocation_attempts").notNull().default(0),
    // A revogação desistiu: o painel avisa que o dono precisa desligar na instalação.
    revocationFailedAt: timestamp("revocation_failed_at", { withTimezone: true }),
    advertiser: jsonb("advertiser"),
    termsVersion: text("terms_version").notNull(),
    termsAcceptedAt: timestamp("terms_accepted_at", { withTimezone: true }).notNull(),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull(),
    reconnectedAt: timestamp("reconnected_at", { withTimezone: true }),
    nextReadAt: timestamp("next_read_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    // Espera comum do site depois de uma falha: adia a passada e os avisos (ADR-009, item 7).
    retryAt: timestamp("retry_at", { withTimezone: true }),
    // Cópia das fotos (ADR-011, item 4): concessão e espera próprias, separadas das do feed.
    // Ao liberar, a concessão fica com a hora em que parou: o site atendido há mais tempo
    // vem primeiro.
    photosLeaseUntil: timestamp("photos_lease_until", { withTimezone: true }),
    photosRetryAt: timestamp("photos_retry_at", { withTimezone: true }),
    photosFailures: integer("photos_failures").notNull().default(0),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastReadAt: timestamp("last_read_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastResult: text("last_result"),
    lastError: text("last_error"),
    offerCount: integer("offer_count").notNull().default(0),
    // Busca por agentes (ADR-015, item 5): a última resposta do feed com ofertas trouxe a marca
    // shareWithAgents? null enquanto nenhuma oferta foi lida desde a última autorização.
    agentsAuthorized: boolean("agents_authorized"),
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
    check("site_connections_kind_check", sql`${t.kind} in ('oauth', 'adapter')`),
    check(
      "site_connections_oauth_check",
      sql`${t.kind} <> 'oauth' or (${t.connectionTokenHash} is not null and ${t.revocationEndpoint} is not null)`,
    ),
    check(
      "site_connections_authorization_note_check",
      sql`${t.authorizationNote} is null or char_length(${t.authorizationNote}) between 1 and 500`,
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

// ─────────────────────────────────────────────────────────────────────────────
// Ofertas (ADR-001, item 3; ADR-003; ADR-005; #44)
// ─────────────────────────────────────────────────────────────────────────────

/** tsvector da busca textual (configuração vitrine_pt), calculado na gravação. */
const tsvector = customType<{ data: string }>({
  dataType: () => "tsvector",
});

/** active: no feed; removed: marcador da oferta retirada, sem payload (ADR-003). */
export const OFFER_STATUSES = ["active", "removed"] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

/** Tipos de imóvel do feed (ADR-004: casas, apartamentos, terrenos, comerciais, rurais). */
export const PROPERTY_TYPES = ["house", "apartment", "land", "commercial", "rural"] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

/** Finalidade da oferta no feed. */
export const PURPOSES = ["sale", "rent"] as const;
export type Purpose = (typeof PURPOSES)[number];

/**
 * Ofertas lidas dos feeds: colunas de consulta mais o payload validado (ADR-001, item
 * 3). `id` é interno e estável; o `slug` termina no id curto (12 dígitos hexadecimais
 * do id, ADR-004). A oferta retirada vira marcador (ADR-003, item 1): `status`
 * removed, com payload, busca, preço e hash nulos; a que volta reaproveita a linha.
 * As ofertas somem com o site (remoção pelo admin).
 */
export const offers = pgTable(
  "offers",
  {
    id: uuid("id").primaryKey(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => siteConnections.id, { onDelete: "cascade" }),
    offerId: text("offer_id").notNull(),
    propertyId: text("property_id").notNull(),
    slug: text("slug").notNull(),
    status: text("status").$type<OfferStatus>().notNull(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    // Última vez que o feed trouxe a oferta válida, mesmo sem mudança: é por aqui que o
    // fim da passada sabe o que retirar (ADR-009, item 4). Sem índice, para a gravação
    // não mexer nos outros. null no marcador e no que foi gravado antes do feed v2.
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    // null quando o município não foi resolvido (ADR-005): a página usa o city do payload.
    cityCode: integer("city_code").references(() => municipalities.code),
    state: char("state", { length: 2 }),
    type: text("type").$type<PropertyType>().notNull(),
    purpose: text("purpose").$type<Purpose>().notNull(),
    priceCents: bigint("price_cents", { mode: "number" }),
    // Quartos informados no feed, para o filtro da busca (#86); null quando não informados.
    bedrooms: integer("bedrooms"),
    // Marca shareWithAgents da última leitura (ADR-015, item 4); ausente no feed vale false.
    // Quem decide o que vai a agentes é agentOfferCondition (src/offers/visibility.ts).
    shareWithAgents: boolean("share_with_agents").notNull().default(false),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    availabilityCheckedAt: timestamp("availability_checked_at", { withTimezone: true }),
    sourceUpdatedAt: timestamp("source_updated_at", { withTimezone: true }),
    payloadHash: text("payload_hash"),
    feedVersion: text("feed_version"),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    searchVector: tsvector("search_vector"),
    searchTerms: text("search_terms"),
    // Quando as fotos ficaram prontas para a oferta aparecer (ADR-011, item 5); null esconde
    // a oferta e é o valor do marcador. Só src/photos/ a preenche.
    photosReadyAt: timestamp("photos_ready_at", { withTimezone: true }),
    // A espera da estreia acabou: todas as fotos já tiveram desfecho ao menos uma vez. Daí
    // em diante, uma foto copiada basta para a oferta aparecer.
    photosSettled: boolean("photos_settled").notNull().default(false),
  },
  (t) => [
    uniqueIndex("offers_site_offer_key").on(t.siteId, t.offerId),
    uniqueIndex("offers_slug_key").on(t.slug),
    index("offers_filter_idx").on(t.status, t.cityCode, t.type, t.purpose, t.priceCents),
    index("offers_updated_idx").on(t.status, t.sourceUpdatedAt, t.id),
    index("offers_site_status_idx").on(t.siteId, t.status),
    index("offers_removed_at_idx").on(t.removedAt),
    index("offers_search_vector_idx").using("gin", t.searchVector),
    index("offers_search_terms_idx").using("gin", t.searchTerms.op("gin_trgm_ops")),
    check("offers_status_check", sql`${t.status} in ('active', 'removed')`),
    check(
      "offers_type_check",
      sql`${t.type} in ('house', 'apartment', 'land', 'commercial', 'rural')`,
    ),
    check("offers_purpose_check", sql`${t.purpose} in ('sale', 'rent')`),
    check("offers_price_check", sql`${t.priceCents} is null or ${t.priceCents} >= 0`),
    check(
      "offers_payload_hash_check",
      sql`${t.payloadHash} is null or ${t.payloadHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "offers_marker_check",
      // Ativa tem payload, preço e hash; o marcador não tem dado além do mínimo (ADR-003).
      sql`(${t.status} = 'active' and ${t.removedAt} is null and ${t.payload} is not null and ${t.priceCents} is not null and ${t.payloadHash} is not null and ${t.searchVector} is not null and ${t.searchTerms} is not null)
        or (${t.status} = 'removed' and ${t.removedAt} is not null and ${t.payload} is null and ${t.priceCents} is null and ${t.payloadHash} is null and ${t.searchVector} is null and ${t.searchTerms} is null)`,
    ),
  ],
);

/**
 * Situação da cópia de uma foto (ADR-011): failed é a que desistiu por ora. Uma `copied` com
 * `next_attempt_at` continua no ar e ainda tem uma versão por baixar (a que virou principal).
 */
export const PHOTO_STATUSES = ["pending", "copied", "failed"] as const;
export type PhotoStatus = (typeof PHOTO_STATUSES)[number];

/** Uma versão copiada de uma foto: o arquivo é `<id da foto>-<width>.jpg`. */
export interface PhotoFile {
  width: number;
  height: number;
  bytes: number;
}

/**
 * Estado da cópia das fotos (ADR-011, item 7), nunca os dados da foto: o endereço fica só
 * no payload, e aqui só o SHA-256 dele (`source_hash`), que é a identidade da foto. `id` é
 * um uuid v4 próprio, o nome dos arquivos. `offer_id` nulo marca a foto cujos arquivos o
 * worker precisa apagar. `site_id` não tem chave estrangeira, para a remoção de um site
 * não apagar as linhas antes dos arquivos.
 */
export const offerPhotos = pgTable(
  "offer_photos",
  {
    id: uuid("id").primaryKey(),
    siteId: uuid("site_id").notNull(),
    offerId: uuid("offer_id").references(() => offers.id, { onDelete: "set null" }),
    sourceHash: text("source_hash").notNull(),
    position: integer("position").notNull(),
    status: text("status").$type<PhotoStatus>().notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    // Só o código da falha, nunca o endereço.
    lastError: text("last_error"),
    files: jsonb("files").$type<PhotoFile[]>().notNull().default([]),
    copiedAt: timestamp("copied_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("offer_photos_offer_source_key").on(t.offerId, t.sourceHash),
    index("offer_photos_site_status_idx").on(t.siteId, t.status, t.nextAttemptAt),
    index("offer_photos_orphan_idx").on(t.id).where(sql`${t.offerId} is null`),
    check("offer_photos_status_check", sql`${t.status} in ('pending', 'copied', 'failed')`),
    check("offer_photos_source_hash_check", sql`${t.sourceHash} ~ '^[0-9a-f]{64}$'`),
    check("offer_photos_attempts_check", sql`${t.attempts} >= 0`),
  ],
);

/** Aviso de uma leitura no histórico: só o id da oferta (do feed) e o motivo, nunca dados dela. */
export interface ReadWarning {
  /** rejected: oferta recusada; unresolved_city: município fora da tabela do IBGE. */
  kind: "rejected" | "unresolved_city";
  /** null quando a oferta recusada nem trouxe um id válido. */
  offerId: string | null;
  /** Motivo da recusa (OfferRejection de src/feed/contract.ts). */
  reason?: string;
}

/**
 * Tipos de leitura do histórico (ADR-009, item 8): `full` é a passada completa;
 * `notices`, o atendimento de um grupo de avisos (#94).
 */
export const READ_KINDS = ["full", "notices"] as const;
export type ReadKind = (typeof READ_KINDS)[number];

/**
 * Histórico de leituras por site (ADR-003, item 3; #5; ADR-009, item 8): uma linha por
 * leitura feita (a que reivindicou a conexão), guardada por READ_LOG_RETENTION_DAYS e
 * apagada com o site. `result` é ok, partial, unauthorized (401), discarded (a conexão
 * mudou no meio), interrupted (o worker encerrou) ou o código da falha; `error` é o
 * texto sem URL, cabeçalho, chave, cursor nem corpo. A passada interrompida registra o
 * que fez até parar.
 */
export const siteReads = pgTable(
  "site_reads",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => siteConnections.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ReadKind>().notNull().default("full"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    result: text("result").notNull(),
    httpStatus: integer("http_status"),
    // Páginas lidas e gravadas; null no histórico de antes do feed v2.
    pages: integer("pages"),
    // Buscas por ids respondidas; só nas linhas `notices`.
    lookups: integer("lookups"),
    offersSeen: integer("offers_seen"),
    offersUpserted: integer("offers_upserted"),
    offersRemoved: integer("offers_removed"),
    offersRejected: integer("offers_rejected"),
    warnings: jsonb("warnings").$type<ReadWarning[]>().notNull().default([]),
    error: text("error"),
  },
  (t) => [
    index("site_reads_site_id_idx").on(t.siteId, t.startedAt),
    index("site_reads_started_at_idx").on(t.startedAt),
    check("site_reads_kind_check", sql`${t.kind} in ('full', 'notices')`),
  ],
);

/** Tipos do aviso de mudança (protocolo de marketplace v1, fechados na versão 1). */
export const NOTICE_TYPES = [
  "offers.changed",
  "advertiser.changed",
  "catalog.reset",
  "connection.revoked",
] as const;
export type NoticeType = (typeof NOTICE_TYPES)[number];

/**
 * Resultado de um aviso (ADR-009, itens 7 e 8): `done`, atendido; `covered`, coberto por
 * uma passada que começou depois dele; `gave_up`, saiu da fila na quinta falha. Os demais
 * são descartes: `not_confirmed` (connection.revoked com o feed respondendo),
 * `connection_closed` e `reconnected`.
 */
export const NOTICE_RESULTS = [
  "done",
  "covered",
  "gave_up",
  "not_confirmed",
  "connection_closed",
  "reconnected",
] as const;
export type NoticeResult = (typeof NOTICE_RESULTS)[number];

/**
 * Avisos de mudança recebidos (ADR-009, itens 7 e 8): a fila do worker e o registro do que
 * chegou. O aviso é só uma pista de quais ofertas buscar, sem dado delas. Único por site e
 * `event_id`: o repetido só soma em `repeats`. Pendente é `processed_at` nulo, e um
 * pendente nunca é apagado; os demais seguem READ_LOG_RETENTION_DAYS. Some com o site.
 */
export const changeNotices = pgTable(
  "change_notices",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    siteId: uuid("site_id")
      .notNull()
      .references(() => siteConnections.id, { onDelete: "cascade" }),
    eventId: uuid("event_id").notNull(),
    // key_version da conexão no recebimento: outra significa que o site foi reconectado.
    keyVersion: integer("key_version").notNull(),
    type: text("type").$type<NoticeType>().notNull(),
    offerIds: uuid("offer_ids").array().notNull().default(sql`'{}'::uuid[]`),
    // Só para registro: não serve para descartar nem ordenar (protocolo v1).
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    repeats: integer("repeats").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    result: text("result").$type<NoticeResult>(),
  },
  (t) => [
    uniqueIndex("change_notices_site_event_key").on(t.siteId, t.eventId),
    index("change_notices_pending_idx")
      .on(t.siteId, t.receivedAt)
      .where(sql`${t.processedAt} is null`),
    index("change_notices_received_at_idx").on(t.receivedAt),
    check(
      "change_notices_type_check",
      sql`${t.type} in ('offers.changed', 'advertiser.changed', 'catalog.reset', 'connection.revoked')`,
    ),
    check(
      "change_notices_offer_ids_check",
      sql`case when ${t.type} = 'offers.changed' then cardinality(${t.offerIds}) between 1 and 100 else cardinality(${t.offerIds}) = 0 end`,
    ),
    check(
      "change_notices_result_check",
      sql`(${t.processedAt} is null) = (${t.result} is null) and (${t.result} is null or ${t.result} in ('done', 'covered', 'gave_up', 'not_confirmed', 'connection_closed', 'reconnected'))`,
    ),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Painel: contas, sessões, links de ativação e auditoria (ADR-002, #4)
// ─────────────────────────────────────────────────────────────────────────────

/** Papéis do painel (ADR-002, item 3). O mapa de permissões fica em src/authz/. */
export const ROLES = ["admin", "operator"] as const;
export type Role = (typeof ROLES)[number];

/** pending: aguardando a ativação; active: pode entrar; blocked: bloqueada pelo admin. */
export const ACCOUNT_STATUSES = ["pending", "active", "blocked"] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

/** De onde vem o papel da conta: do painel ou do claim do provedor (OIDC_ROLE_CLAIM). */
export const ROLE_SOURCES = ["panel", "claim"] as const;
export type RoleSource = (typeof ROLE_SOURCES)[number];

/**
 * Contas do painel (ADR-002, item 4). A senha fica só como hash scrypt
 * (`scrypt$N$r$p$sal$hash`); o segredo do TOTP, cifrado no formato v1 com AAD
 * `account:<id>`. `totp_last_step` recusa a repetição de um código. `failed_attempts`
 * e `retry_after` são a espera crescente por conta (ADR-002, item 5). No modo oidc
 * (ADR-007), `oidc_issuer` e `oidc_subject` identificam a pessoa no provedor, nunca o
 * e-mail, e `role_source` diz se o papel vem do painel ou do claim.
 */
export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").primaryKey(),
    username: text("username").notNull(),
    displayName: text("display_name").notNull(),
    role: text("role").$type<Role>().notNull(),
    status: text("status").$type<AccountStatus>().notNull(),
    passwordHash: text("password_hash"),
    totpSecretCiphertext: text("totp_secret_ciphertext"),
    totpLastStep: bigint("totp_last_step", { mode: "number" }),
    oidcIssuer: text("oidc_issuer"),
    oidcSubject: text("oidc_subject"),
    roleSource: text("role_source").$type<RoleSource>().notNull().default("panel"),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    failedAttempts: integer("failed_attempts").notNull().default(0),
    retryAfter: timestamp("retry_after", { withTimezone: true }),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("accounts_username_key").on(t.username),
    uniqueIndex("accounts_oidc_identity_key").on(t.oidcIssuer, t.oidcSubject),
    check("accounts_role_check", sql`${t.role} in ('admin', 'operator')`),
    check("accounts_status_check", sql`${t.status} in ('pending', 'active', 'blocked')`),
    check("accounts_username_check", sql`${t.username} ~ '^[a-z0-9][a-z0-9._-]{2,63}$'`),
    check("accounts_display_name_check", sql`char_length(${t.displayName}) between 1 and 100`),
    check(
      "accounts_active_check",
      // No modo oidc não há senha, e o TOTP pode faltar (OIDC_MFA=idp, ou até o cadastro).
      sql`${t.status} <> 'active' or (${t.activatedAt} is not null and (${t.oidcSubject} is not null or (${t.passwordHash} is not null and ${t.totpSecretCiphertext} is not null)))`,
    ),
    check("accounts_role_source_check", sql`${t.roleSource} in ('panel', 'claim')`),
    check(
      "accounts_oidc_identity_check",
      sql`(${t.oidcIssuer} is null) = (${t.oidcSubject} is null) and (${t.oidcSubject} is null or char_length(${t.oidcSubject}) between 1 and 255)`,
    ),
  ],
);

/**
 * Etapa da sessão: totp aguarda o código depois da senha ou do provedor; totp_setup, o
 * cadastro do código no modo oidc; active é a sessão do painel.
 */
export const SESSION_STAGES = ["totp", "totp_setup", "active"] as const;
export type SessionStage = (typeof SESSION_STAGES)[number];

/**
 * Sessões do painel (ADR-002, item 2). O cookie leva 32 bytes aleatórios; o banco
 * guarda só o SHA-256. `expires_at` é o limite total (12 h, 5 min na etapa totp ou 15 min
 * na totp_setup); o limite sem uso (1 h) é conferido por `last_seen_at`. A etapa totp_setup
 * guarda o segredo ainda não confirmado, cifrado com a AAD da conta.
 */
export const sessions = pgTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    stage: text("stage").$type<SessionStage>().notNull(),
    totpSecretCiphertext: text("totp_secret_ciphertext"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("sessions_account_id_idx").on(t.accountId),
    index("sessions_expires_at_idx").on(t.expiresAt),
    check("sessions_stage_check", sql`${t.stage} in ('totp', 'totp_setup', 'active')`),
    check(
      "sessions_totp_setup_check",
      sql`(${t.stage} = 'totp_setup') = (${t.totpSecretCiphertext} is not null)`,
    ),
    check("sessions_token_hash_check", sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Links de ativação (ADR-002, item 4): uso único, 24 h, só o SHA-256 do token.
 * `created_by` é a conta do admin, ou null quando veio do CLI.
 */
export const activationTokens = pgTable(
  "activation_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by").references(() => accounts.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => [
    index("activation_tokens_account_id_idx").on(t.accountId),
    index("activation_tokens_expires_at_idx").on(t.expiresAt),
    check("activation_tokens_token_hash_check", sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Quem fez a ação auditada: uma conta do painel, o CLI, a própria vitrine (system:
 * conexão feita pelo corretor, 401 do feed, retentativas) ou um visitante sem conta
 * identificada (anonymous: falha de entrada).
 */
export const ACTOR_KINDS = ["account", "cli", "system", "anonymous"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

/**
 * Auditoria do painel (ADR-002, item 6; ADR-008, item 8). Nunca guarda segredo. O IP
 * é dado pessoal, fica até AUDIT_RETENTION_DAYS e é nulo para system e cli.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    actorAccountId: uuid("actor_account_id").references(() => accounts.id, {
      onDelete: "set null",
    }),
    actorKind: text("actor_kind").$type<ActorKind>().notNull(),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    ip: text("ip"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    index("audit_log_at_idx").on(t.at),
    index("audit_log_actor_account_id_idx").on(t.actorAccountId, t.id),
    index("audit_log_action_idx").on(t.action, t.id),
    index("audit_log_target_idx").on(t.targetType, t.targetId, t.id),
    check(
      "audit_log_actor_kind_check",
      sql`${t.actorKind} in ('account', 'cli', 'system', 'anonymous')`,
    ),
    check(
      "audit_log_actor_check",
      // Só a conta tem actor_account_id (que vira null se a conta sumir).
      sql`${t.actorKind} = 'account' or ${t.actorAccountId} is null`,
    ),
    check("audit_log_ip_check", sql`${t.actorKind} not in ('system', 'cli') or ${t.ip} is null`),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Termo de adesão (ADR-012; #82)
// ─────────────────────────────────────────────────────────────────────────────

/** Tamanho máximo do texto do termo, em caracteres. */
export const MAX_TERMS_LENGTH = 50_000;

/**
 * Versões publicadas do termo de adesão. Só recebe inserções: a linha diz o que cada
 * conexão aceitou (`site_connections.terms_version` traz a `version`). Vale a de maior `id`.
 */
export const adhesionTerms = pgTable(
  "adhesion_terms",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    version: text("version").notNull(),
    body: text("body").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull(),
    publishedBy: uuid("published_by").references(() => accounts.id, { onDelete: "set null" }),
  },
  (t) => [
    uniqueIndex("adhesion_terms_version_key").on(t.version),
    check("adhesion_terms_version_check", sql`${t.version} ~ '^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$'`),
    check("adhesion_terms_body_check", sql`char_length(${t.body}) between 1 and 50000`),
  ],
);

/**
 * O rascunho do termo: uma linha só. `revision` muda a cada gravação, para ninguém salvar
 * por cima do que não viu nem publicar um texto diferente do que revisou.
 */
export const adhesionTermDraft = pgTable(
  "adhesion_term_draft",
  {
    id: integer("id").primaryKey().default(1),
    body: text("body").notNull(),
    revision: uuid("revision").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    updatedBy: uuid("updated_by").references(() => accounts.id, { onDelete: "set null" }),
  },
  (t) => [
    check("adhesion_term_draft_single_check", sql`${t.id} = 1`),
    check("adhesion_term_draft_body_check", sql`char_length(${t.body}) between 1 and 50000`),
  ],
);

// ─────────────────────────────────────────────────────────────────────────────
// Publicação por município (ADR-013; #131)
// ─────────────────────────────────────────────────────────────────────────────

/** all: ofertas de qualquer município (padrão); released: só as dos municípios liberados. */
export const PUBLICATION_MODES = ["all", "released"] as const;
export type PublicationMode = (typeof PUBLICATION_MODES)[number];

/** Tetos do limite de referência, só para recusar um valor digitado errado. */
export const MAX_THRESHOLD_ADVERTISERS = 1_000;
export const MAX_THRESHOLD_OFFERS = 100_000;

/**
 * Modo de publicação e limite de referência: uma linha só, criada pela migração. Sem ela,
 * nenhuma oferta aparece. `revision` sobe a cada mudança no que é visível e descarta as
 * listas em memória do web (src/offers/cache.ts). Só src/cities/ escreve aqui.
 */
export const offerPublication = pgTable(
  "offer_publication",
  {
    id: integer("id").primaryKey().default(1),
    mode: text("mode").$type<PublicationMode>().notNull().default("all"),
    // Limite de referência: orienta o operador, não libera nada sozinho.
    thresholdAdvertisers: integer("threshold_advertisers").notNull().default(3),
    thresholdOffers: integer("threshold_offers").notNull().default(20),
    revision: integer("revision").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("offer_publication_single_check", sql`${t.id} = 1`),
    check("offer_publication_mode_check", sql`${t.mode} in ('all', 'released')`),
    check(
      "offer_publication_threshold_check",
      sql`${t.thresholdAdvertisers} between 1 and 1000 and ${t.thresholdOffers} between 1 and 100000`,
    ),
  ],
);

/**
 * Municípios liberados. Só valem no modo `released`, mas a lista pode ser preparada antes e
 * continua guardada ao voltar para `all`. Fechar apaga a linha; o histórico é a auditoria.
 */
export const releasedCities = pgTable("released_cities", {
  cityCode: integer("city_code")
    .primaryKey()
    .references(() => municipalities.code),
  releasedAt: timestamp("released_at", { withTimezone: true }).notNull(),
});

// ─────────────────────────────────────────────────────────────────────────────
// API de leitura (ADR-014; #128)
// ─────────────────────────────────────────────────────────────────────────────

/** O que uma chave da API pode ler. */
export const API_SCOPES = ["cities:read", "connections:read"] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** Tamanho máximo do nome de uma chave da API. */
export const MAX_API_KEY_NAME = 80;

/**
 * Chaves da API em vigor. Só o SHA-256 fica no banco: a chave aparece uma vez, na criação.
 * Revogar apaga a linha; o histórico é a auditoria. Só src/api/keys.ts escreve aqui.
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey(),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull(),
    scopes: text("scopes").array().$type<ApiScope[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    createdBy: uuid("created_by").references(() => accounts.id, { onDelete: "set null" }),
    // Com precisão de um minuto, para a leitura não gravar a cada pedido.
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("api_keys_name_key").on(t.name),
    uniqueIndex("api_keys_key_hash_key").on(t.keyHash),
    check("api_keys_name_check", sql`char_length(${t.name}) between 1 and 80`),
    check("api_keys_key_hash_check", sql`${t.keyHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "api_keys_scopes_check",
      sql`cardinality(${t.scopes}) > 0 and ${t.scopes} <@ array['cities:read', 'connections:read']`,
    ),
  ],
);
