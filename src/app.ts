import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance, LogController } from "fastify";
import type { DestinationStream } from "pino";
import { OidcClient } from "./auth/oidc-client.js";
import { loadSession } from "./auth/sessions.js";
import { registerPanelGuard } from "./authz/guard.js";
import {
  type Config,
  type ConnectionApproval,
  DEFAULT_AGENT_SEARCH_HOURLY_LIMIT,
  type MarketplaceConfig,
  type OidcConfig,
} from "./config.js";
import {
  CONNECT_PATH,
  clientIdFor,
  type MarketplaceAvailability,
  resolveMarketplace,
} from "./connections/documents.js";
import type { Keyring } from "./crypto/keyring.js";
import type { Db } from "./db/client.js";
import { LOG_SERIALIZERS } from "./logger.js";
import type { SafeFetch } from "./net/safe-fetch.js";
import {
  DEFAULT_AVAILABILITY_MAX_AGE_MS,
  DEFAULT_SITE_STALE_AFTER_MS,
} from "./offers/visibility.js";
import type { PhotoStorage } from "./photos/storage.js";
import { API_PREFIX, apiRoutes } from "./routes/api/index.js";
import { panelCookieNames } from "./routes/panel/context.js";
import { panelRoutes } from "./routes/panel/index.js";
import { OIDC_CALLBACK_PATH } from "./routes/panel/oidc.js";
import { agentRoutes } from "./routes/public/agents.js";
import { connectionNoticeRoutes } from "./routes/public/connection-notices.js";
import { connectionStatusRoutes } from "./routes/public/connection-status.js";
import { connectionRoutes } from "./routes/public/connections.js";
import { domainChallengeRoutes } from "./routes/public/domain-challenge.js";
import { healthRoutes } from "./routes/public/health.js";
import { homeRoutes } from "./routes/public/home.js";
import { legalRoutes } from "./routes/public/legal.js";
import { offerRoutes } from "./routes/public/offer.js";
import { photoRoutes } from "./routes/public/photos.js";
import { searchRoutes } from "./routes/public/search.js";
import { seoRoutes } from "./routes/public/seo.js";
import { themeRoutes } from "./routes/public/theme.js";
import { CityList, HomeOfferList } from "./search/query.js";
import { Csrf } from "./security/csrf.js";
import { registerSecurityHeaders } from "./security/headers.js";
import { Sitemap } from "./seo/sitemap.js";
import { CurrentTerms, type PublishedTerms, TERMS_PATH } from "./terms/store.js";
import { createPublicEngine } from "./theme/engine.js";
import { type LoadedTheme, loadTheme, type ThemeLegal } from "./theme/identity.js";
import { BUILTIN_ASSETS, BUILTIN_ASSETS_PREFIX, buildPresentation } from "./theme/presentation.js";
import { buildPageView, type PageContext } from "./views/page.js";
import { buildLayout } from "./views/panel.js";
import { createPanelEngine } from "./views/panel-engine.js";

/** O que a conexão dos sites precisa (ADR-008): banco, cifragem e cliente seguro. */
export interface ConnectionDependencies {
  db: Db;
  keyring: Keyring;
  safeFetch: SafeFetch;
  publicUrl: string;
  approval: ConnectionApproval;
  marketplace: MarketplaceConfig;
  /** SITE_STALE_AFTER: as páginas públicas escondem as ofertas do site parado (ADR-003). */
  siteStaleAfterMs?: number;
  /** AVAILABILITY_MAX_AGE: a regra de visibilidade esconde a oferta com disponibilidade velha (#6). */
  availabilityMaxAgeMs?: number;
  /** Validade em memória (ms) da lista de municípios e das ofertas do início; sem ela, lidas a cada pedido. */
  cityListCacheMs?: number;
  /** Relógio (testes). */
  now?: () => Date;
}

/** O que o painel precisa (ADR-002): banco, cifragem (TOTP e CSRF) e a origem pública. */
export interface PanelDependencies {
  db: Db;
  keyring: Keyring;
  publicUrl: string;
  /**
   * Cliente seguro para revogar a chave ao recusar ou encerrar (ADR-008); sem ele, a
   * revogação fica pendente para o worker.
   */
  safeFetch?: SafeFetch;
  /**
   * Entrada pelo provedor de identidade (ADR-007); sem ela, o modo local. O cliente HTTP é
   * outro, que aceita endereços privados: o emissor é configurado pelo operador.
   */
  oidc?: { config: OidcConfig; fetch: SafeFetch } | null;
  /** CONNECTION_APPROVAL, mostrado na lista de sites (padrão manual). */
  approval?: ConnectionApproval;
  /** ADAPTER_ORIGINS: de onde o admin pode cadastrar um adaptador (ADR-017). */
  adapterOrigins?: readonly string[];
  /** SITE_STALE_AFTER, para o painel dizer que as ofertas de um site parado sumiram. */
  siteStaleAfterMs?: number;
  /** MEDIA_DIR e PHOTOS_MAX_BYTES, para o aviso de espaço das fotos (ADR-011). */
  photos?: Pick<Config["photos"], "dir" | "maxBytes">;
  /** AVAILABILITY_MAX_AGE, para o contador "ofertas na vitrine" usar a mesma regra das páginas públicas. */
  availabilityMaxAgeMs?: number;
  /** Relógio (testes). */
  now?: () => Date;
}

export interface AppDependencies {
  config: Pick<Config, "logLevel" | "themeDir" | "searchTextEnabled" | "publicUrlIsHttps"> &
    Partial<
      Pick<
        Config,
        | "trustProxy"
        | "publicUrl"
        | "robotsDisallowAll"
        | "feedAllowPrivate"
        | "agentSearchEnabled"
        | "agentSearchHourlyLimit"
        | "agentSearchAssistantUri"
        | "openaiAppsChallengeToken"
      >
    >;
  /** Confere se o banco responde (usado pelo /healthz). */
  checkDatabase: () => Promise<boolean>;
  /** Tema já carregado (testes); por padrão, lido de config.themeDir. */
  theme?: LoadedTheme;
  /** Conexão dos sites; sem ela, /conectar e os documentos do protocolo não existem. */
  connections?: ConnectionDependencies;
  /** Painel do operador; sem ele, toda rota sob /painel é negada. */
  panel?: PanelDependencies;
  /** Cópias das fotos, servidas em /fotos/ (ADR-011); sem o armazenamento, a rota não existe. */
  photos?: PhotoStorage;
  /** Destino do log (testes conferem que segredos não aparecem). */
  logStream?: DestinationStream;
}

/** Caminhos redigidos no log (blueprint de backend, logging). */
export const LOG_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
];

/**
 * Monta a aplicação Fastify sem abrir porta. web.ts chama listen(); os testes usam
 * inject().
 */
export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const trustProxy = deps.config.trustProxy ?? [];
  // Modo local (ADR-010): sites locais por http:. A configuração só o aceita com PUBLIC_URL local.
  const localMode = deps.config.feedAllowPrivate ?? false;
  const app = Fastify({
    logger: {
      level: deps.config.logLevel,
      redact: { paths: LOG_REDACT_PATHS, censor: "[redigido]" },
      // Sem os parâmetros das consultas que falharam (hash de senha, segredo cifrado).
      serializers: LOG_SERIALIZERS,
      ...(deps.logStream ? { stream: deps.logStream } : {}),
    },
    // O log por requisição é feito abaixo, sem IP e sem query string (ADR-003).
    logController: new LogController({ disableRequestLogging: true }),
    // Só o proxy confiável informa o IP do visitante (limite por IP de /conectar).
    trustProxy: trustProxy.length > 0 ? trustProxy : false,
  });

  // Sem TRUST_PROXY, um proxy na frente faz todos os visitantes terem o mesmo IP, e o
  // limite por IP de /conectar vale para todos juntos. Avisa uma vez.
  if (trustProxy.length === 0) {
    let warned = false;
    app.addHook("onRequest", async (request) => {
      if (!warned && request.headers["x-forwarded-for"] !== undefined) {
        warned = true;
        app.log.warn(
          "requisição com X-Forwarded-For e TRUST_PROXY vazia: configure TRUST_PROXY com o endereço do proxy",
        );
      }
    });
  }

  app.addHook("onResponse", async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        route: request.routeOptions.url ?? "(sem rota)",
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      "requisição",
    );
  });

  const theme = deps.theme ?? loadTheme(deps.config.themeDir);
  for (const warning of theme.warnings) app.log.warn({ theme: theme.themeDir }, warning);
  const presentation = buildPresentation(theme);
  const engine = createPublicEngine({
    themeDir: theme.themeDir,
    themeTemplates: theme.templatesEnabled,
    themeAssetUrl: presentation.themeAssetUrl,
  });

  const connections = deps.connections;
  let cities: CityList | null = null;
  let homeOffers: HomeOfferList | null = null;
  // O termo publicado no painel vale no lugar do tema (ADR-012). A leitura daqui é a que o
  // rodapé e o menu usam; /conectar e /termo-de-adesao leem de novo a cada pedido.
  const terms = new CurrentTerms(connections?.db ?? deps.panel?.db ?? null);
  await terms.read();
  const legal = (published: PublishedTerms | null): ThemeLegal =>
    published
      ? {
          ...theme.identity.legal,
          adhesionTermsUrl: TERMS_PATH,
          adhesionTermsVersion: published.version,
        }
      : theme.identity.legal;
  const agentSearchEnabled = deps.config.agentSearchEnabled ?? false;
  const availability = (published: PublishedTerms | null) =>
    connections
      ? resolveMarketplace({
          publicUrl: connections.publicUrl,
          marketplace: connections.marketplace,
          siteName: theme.identity.name,
          logoUrl: presentation.site.logoUrl,
          legal: legal(published),
          agentSearch: agentSearchEnabled,
          assistantUri: deps.config.agentSearchAssistantUri ?? null,
        })
      : null;
  const atStart = availability(terms.latest);
  if (atStart && !atStart.available) {
    app.log.warn(
      { missing: atStart.missing },
      "conexão de sites indisponível: publique o termo de adesão no painel e configure no theme.json o que falta",
    );
    if (agentSearchEnabled) {
      app.log.warn(
        { missing: atStart.missing },
        "AGENT_SEARCH_ENABLED=true ainda sem efeito: a busca por agentes de IA depende da conexão de sites",
      );
    }
  }
  if (deps.config.agentSearchAssistantUri && !agentSearchEnabled) {
    app.log.warn(
      "AGENT_SEARCH_ASSISTANT_URI sem efeito: o endereço do assistente só é declarado com AGENT_SEARCH_ENABLED=true",
    );
  }
  // Sem a conexão de sites disponível, ligar a busca por agentes não tem efeito (ADR-015, item 1).
  // Conferida a cada uso: publicar o termo no painel abre a conexão e a busca sem reiniciar.
  const agentSearch = () => agentSearchEnabled && availability(terms.latest)?.available === true;
  // Base das canônicas, do Open Graph e do sitemap (ADR-004).
  const publicUrl =
    deps.config.publicUrl ?? connections?.publicUrl ?? deps.panel?.publicUrl ?? null;
  const pageContext = (currentPath: string): PageContext => ({
    currentPath,
    publicUrl,
    searchTextEnabled: deps.config.searchTextEnabled,
    site: {
      ...presentation.site,
      legal: { ...presentation.site.legal, adhesionTermsUrl: legal(terms.latest).adhesionTermsUrl },
    },
    connectUrl: availability(terms.latest)?.available ? CONNECT_PATH : null,
    localMode,
  });

  /** Página de status (404, 500) pelo tema; texto puro se o template falhar. */
  const renderStatusPage = async (
    template: "not-found" | "error",
    title: string,
    currentPath: string,
  ): Promise<string | null> => {
    try {
      const page = buildPageView(
        pageContext(currentPath),
        title,
        template === "error"
          ? "Algo deu errado. Tente de novo em alguns instantes."
          : "A página que você procurou não existe ou saiu do ar.",
        { noindex: true, noCanonical: true },
      );
      return await engine.renderFile(template, { page });
    } catch (err) {
      app.log.error({ err }, "falha ao renderizar a página de status");
      return null;
    }
  };

  app.setErrorHandler(async (error, request, reply) => {
    const status = (error as { statusCode?: number }).statusCode;
    const code = status !== undefined && status >= 400 && status < 500 ? status : 500;
    // Erro do cliente (inclusive o limite de pedidos) não é falha da vitrine.
    if (code === 500) request.log.error({ err: error }, "erro na requisição");
    else request.log.info({ statusCode: code }, "requisição recusada");
    if (code === 429) {
      return reply
        .code(429)
        .type("text/plain; charset=utf-8")
        .send("Muitos pedidos. Tente de novo em alguns minutos.");
    }
    if (code === 500) {
      const path = request.url.split("?")[0] ?? "/";
      const html = await renderStatusPage("error", "Erro inesperado", path);
      if (html !== null) return reply.code(500).type("text/html; charset=utf-8").send(html);
    }
    return reply
      .code(code)
      .type("text/plain; charset=utf-8")
      .send(code === 500 ? "Erro inesperado." : "Requisição inválida.");
  });

  app.setNotFoundHandler(async (request, reply) => {
    const html = await renderStatusPage(
      "not-found",
      "Página não encontrada",
      request.url.split("?")[0] ?? "/",
    );
    if (html !== null) return reply.code(404).type("text/html; charset=utf-8").send(html);
    return reply.code(404).type("text/plain; charset=utf-8").send("Página não encontrada.");
  });

  registerSecurityHeaders(app, { hsts: deps.config.publicUrlIsHttps });
  await app.register(cookie);

  // Painel: o hook da raiz nega por padrão toda rota sob /painel sem declaração de
  // acesso, de qualquer plugin (ADR-002, item 3).
  const panel = deps.panel;
  const panelEngine = createPanelEngine();
  const panelCookies = panelCookieNames(deps.config.publicUrlIsHttps);
  const panelNow = panel?.now ?? (() => new Date());
  const csrf = panel ? new Csrf(panel.keyring) : null;
  const panelChrome = {
    siteName: theme.identity.name,
    cssUrl: BUILTIN_ASSETS.url(BUILTIN_ASSETS_PREFIX, "painel.css") ?? "/assets/painel.css",
    faviconUrl: BUILTIN_ASSETS.url(BUILTIN_ASSETS_PREFIX, "favicon.svg") ?? "/assets/favicon.svg",
    localMode,
  };
  registerPanelGuard(app, {
    publicUrl: panel?.publicUrl ?? "",
    loadSession: async (request) =>
      panel
        ? loadSession(panel.db, request.cookies[panelCookies.session], "active", panelNow())
        : null,
    verifyCsrf: (session, token) => csrf?.verify(`session:${session.tokenHash}`, token) ?? false,
    forbidden: async (request, reply, reason) => {
      request.log.info({ reason }, "acesso ao painel negado");
      const session = request.panelSession;
      const html = await panelEngine.renderFile("forbidden", {
        shell: buildLayout(
          panelChrome,
          "Acesso negado",
          request.routeOptions.url ?? "/painel",
          session,
          session && csrf ? csrf.token(`session:${session.tokenHash}`) : null,
        ),
        reason,
      });
      return reply.code(403).type("text/html; charset=utf-8").send(html);
    },
  });

  await app.register(themeRoutes, {
    themeCss: presentation.themeCss,
    themeStatic: theme.staticDir,
    builtinAssets: BUILTIN_ASSETS,
  });
  if (deps.photos) await app.register(photoRoutes, { storage: deps.photos });
  await app.register(legalRoutes, { engine, pageContext, pages: theme.legalPages, terms });
  if (deps.config.openaiAppsChallengeToken) {
    await app.register(domainChallengeRoutes, { token: deps.config.openaiAppsChallengeToken });
  }
  if (connections) {
    await app.register(connectionRoutes, {
      engine,
      pageContext,
      availability: async () => availability(await terms.read()) as MarketplaceAvailability,
      publicUrl: connections.publicUrl,
      secureCookie: deps.config.publicUrlIsHttps,
      flow: {
        db: connections.db,
        keyring: connections.keyring,
        safeFetch: connections.safeFetch,
        approval: connections.approval,
        localMode,
        warn: (details, message) => app.log.warn(details, message),
        ...(connections.now ? { now: connections.now } : {}),
      },
    });
  }
  if (connections) {
    const staleAfterMs = connections.siteStaleAfterMs ?? DEFAULT_SITE_STALE_AFTER_MS;
    const availabilityMaxAgeMs = connections.availabilityMaxAgeMs;
    const clock = connections.now;
    // A regra única de visibilidade (src/offers/visibility.ts), com a configuração e o relógio.
    const visibility = () => ({
      staleAfterMs,
      ...(availabilityMaxAgeMs !== undefined ? { availabilityMaxAgeMs } : {}),
      ...(clock ? { now: clock() } : {}),
    });
    cities = new CityList(connections.db, visibility, connections.cityListCacheMs ?? 0);
    homeOffers = new HomeOfferList(
      connections.db,
      visibility,
      presentation.home.recentLimit,
      connections.cityListCacheMs ?? 0,
    );
    await app.register(searchRoutes, {
      db: connections.db,
      engine,
      pageContext,
      visibility,
      cities,
      searchTextEnabled: deps.config.searchTextEnabled,
    });
    await app.register(offerRoutes, { db: connections.db, engine, pageContext, visibility });
    // O status e o aviso respondem mesmo sem a conexão de novos sites disponível.
    await app.register(connectionStatusRoutes, { db: connections.db, agentSearch });
    await app.register(connectionNoticeRoutes, {
      db: connections.db,
      ...(clock ? { now: clock } : {}),
    });
    if (agentSearchEnabled) {
      await app.register(agentRoutes, {
        db: connections.db,
        visibility,
        available: agentSearch,
        publicUrl: connections.publicUrl,
        serverName: connections.marketplace.name ?? theme.identity.name,
        hourlyLimit: deps.config.agentSearchHourlyLimit ?? DEFAULT_AGENT_SEARCH_HOURLY_LIMIT,
        ...(clock ? { now: clock } : {}),
      });
    }
    await app.register(apiRoutes, {
      prefix: API_PREFIX,
      db: connections.db,
      visibility,
      localMode,
      now: clock ?? (() => new Date()),
    });
  }
  let sitemap: Sitemap | null = null;
  if (connections && publicUrl) {
    const staleAfterMs = connections.siteStaleAfterMs ?? DEFAULT_SITE_STALE_AFTER_MS;
    const clock = connections.now;
    sitemap = new Sitemap(
      connections.db,
      () => ({
        staleAfterMs,
        ...(connections.availabilityMaxAgeMs !== undefined
          ? { availabilityMaxAgeMs: connections.availabilityMaxAgeMs }
          : {}),
        ...(clock ? { now: clock() } : {}),
      }),
      connections.cityListCacheMs ?? 0,
    );
  }
  if (publicUrl) {
    await app.register(seoRoutes, {
      publicUrl,
      disallowAll: deps.config.robotsDisallowAll ?? false,
      sitemap,
    });
  }
  await app.register(homeRoutes, {
    engine,
    presentation,
    pageContext,
    cities,
    offers: homeOffers,
  });
  if (panel && csrf) {
    const { oidc } = panel;
    await app.register(panelRoutes, {
      oidc: oidc
        ? new OidcClient(
            oidc.config,
            `${panel.publicUrl}${OIDC_CALLBACK_PATH}`,
            oidc.fetch,
            panelNow,
          )
        : null,
      db: panel.db,
      keyring: panel.keyring,
      csrf,
      engine: panelEngine,
      publicUrl: panel.publicUrl,
      chrome: panelChrome,
      cookies: panelCookies,
      themeWarnings: theme.warnings,
      terms,
      themeLegal: theme.identity.legal,
      now: panelNow,
      approval: panel.approval ?? "manual",
      adapterOrigins: panel.adapterOrigins ?? [],
      siteStaleAfterMs: panel.siteStaleAfterMs ?? DEFAULT_SITE_STALE_AFTER_MS,
      availabilityMaxAgeMs: panel.availabilityMaxAgeMs ?? DEFAULT_AVAILABILITY_MAX_AGE_MS,
      photos: panel.photos ?? null,
      agentSearch,
      revocation: panel.safeFetch
        ? {
            db: panel.db,
            keyring: panel.keyring,
            safeFetch: panel.safeFetch,
            clientId: clientIdFor(panel.publicUrl),
            localMode,
          }
        : null,
    });
  }
  await app.register(healthRoutes, { checkDatabase: deps.checkDatabase });

  return app;
}
