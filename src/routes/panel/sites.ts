import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { LoadedSession } from "../../auth/sessions.js";
import { hasPermission, type Permission } from "../../authz/permissions.js";
import { loadPublication } from "../../cities/publication.js";
import { countUnpublished } from "../../connections/status.js";
import { countAgentOffersBySite } from "../../offers/visibility.js";
import { listPhotoWarnings, sitePhotoSummary } from "../../photos/report.js";
import {
  changeStatus,
  countByStatus,
  deleteSite,
  getSite,
  listSites,
  requestReadNow,
  SiteError,
  type SiteErrorCode,
  type SiteRequester,
  type SiteSummary,
  type StatusAction,
} from "../../sites/moderation.js";
import { listNotices } from "../../sites/notices.js";
import { listReads } from "../../sites/reads.js";
import { type RevocationOutcome, revokeSiteKey } from "../../sites/revocation.js";
import {
  ADAPTER_PATH,
  agentSearchView,
  noticeEntryView,
  PHOTO_WARNINGS_SHOWN,
  photosView,
  RECENT_NOTICES,
  RECENT_READS,
  readEntryView,
  SITES_PATH,
  STATUS_SLUGS,
  siteActions,
  siteDetail,
  siteRow,
  statusFromSlug,
  statusTabs,
} from "../../views/panel-sites.js";
import { bodyField, clientIp, type PanelContext, renderPanel, sessionLayout } from "./context.js";

/**
 * Moderação dos sites no painel (ADR-008, itens 6 e 8). Cada rota declara a permissão
 * da ação; o estado é conferido de novo no servidor, com a linha travada. Recusar e
 * encerrar tentam revogar a chave na instalação logo depois de mudar o estado; se a
 * instalação não responder, a revogação fica pendente para o worker.
 */

const ERROR_MESSAGES: Record<SiteErrorCode, string> = {
  not_found: "Site não encontrado.",
  invalid_state: "A conexão mudou de estado e esta ação não vale mais. Confira o estado atual.",
  invalid_message: "A mensagem pode ter até 500 caracteres de texto simples.",
  leased: "O site está sendo lido agora. Tente de novo quando a leitura terminar.",
  revocation_pending:
    "A revogação da chave ainda está pendente. Remova o registro depois que ela terminar.",
};

const NOTICES: Record<string, string> = {
  aprovada:
    "Conexão aprovada. As ofertas aparecem na vitrine depois da próxima leitura e da cópia das fotos.",
  suspensa: "Conexão suspensa. As ofertas ficam guardadas, sem aparecer na vitrine.",
  reativada: "Conexão reativada. A leitura foi agendada para agora.",
  recusada: "Conexão recusada.",
  encerrada: "Conexão encerrada.",
  adaptador: "Adaptador cadastrado. A primeira leitura foi agendada para agora.",
  "adaptador-alterado": "Adaptador alterado. A leitura foi agendada para agora.",
  leitura: "Leitura agendada. O worker lê o site no próximo ciclo.",
};

/** Acrescentado a quem aprova ou reativa no modo "só os liberados" (ADR-013). */
const RELEASED_ONLY =
  "No modo de publicação atual, só aparecem as ofertas dos municípios liberados.";

const REVOCATION_NOTICES: Record<string, string> = {
  ok: "A chave foi revogada na instalação e apagada da vitrine.",
  pendente:
    "A instalação não respondeu. A revogação fica pendente e o worker tenta de novo; a leitura já parou.",
  falhou:
    "Não foi possível revogar a chave na instalação. Peça ao corretor para desligar a conexão no painel do site.",
};

function requester(request: FastifyRequest): SiteRequester {
  const session = request.panelSession as LoadedSession;
  return { kind: "account", accountId: session.account.id, ip: clientIp(request) };
}

function statusFor(code: SiteErrorCode): number {
  if (code === "not_found") return 404;
  if (code === "invalid_message") return 400;
  return 409;
}

function revocationNotice(outcome: RevocationOutcome | null): string {
  if (outcome === null) return "pendente";
  if (outcome.result === "revoked") return "ok";
  if (outcome.result === "gave_up") return "falhou";
  return "pendente";
}

type IdRequest = FastifyRequest<{ Params: { id: string } }>;

export async function siteRoutes(app: FastifyInstance, ctx: PanelContext) {
  const role = (request: FastifyRequest) => (request.panelSession as LoadedSession).account.role;

  /** Quem está na busca por agentes, pela regra única; null com a busca desligada. */
  const agentViews = async (sites: SiteSummary[], now: Date) => {
    if (!ctx.agentSearch()) return null;
    const counts = await countAgentOffersBySite(
      ctx.db,
      sites.map((site) => site.id),
      {
        staleAfterMs: ctx.siteStaleAfterMs,
        availabilityMaxAgeMs: ctx.availabilityMaxAgeMs,
        now,
      },
    );
    return new Map(
      sites.map((site) => [
        site.id,
        agentSearchView(site, counts.get(site.id) ?? 0, now, ctx.siteStaleAfterMs),
      ]),
    );
  };

  const renderSite = async (
    request: FastifyRequest,
    reply: FastifyReply,
    id: string,
    status: number,
    message: { notice?: string | null; error?: string | null; form?: string } = {},
  ) => {
    const site = await getSite(ctx.db, id);
    if (!site) return renderList(request, reply, 404, ERROR_MESSAGES.not_found);
    const now = ctx.now();
    const unpublished = await countUnpublished(ctx.db, site.id);
    const { mode } = await loadPublication(ctx.db);
    const view = siteDetail(site, now, ctx.siteStaleAfterMs, unpublished);
    const reads = await listReads(ctx.db, site.id, RECENT_READS);
    const notices = await listNotices(ctx.db, site.id, RECENT_NOTICES);
    const photos = await sitePhotoSummary(ctx.db, site.id);
    const photoWarnings = await listPhotoWarnings(ctx.db, site.id, PHOTO_WARNINGS_SHOWN);
    const agents = await agentViews([site], now);
    return renderPanel(ctx, reply, status, "site", {
      shell: sessionLayout(ctx, request, view.host, SITES_PATH),
      site: view,
      agents: agents?.get(site.id) ?? null,
      releasedOnly: mode === "released",
      reads: reads.map(readEntryView),
      notices: notices.map(noticeEntryView),
      photos: photosView(photos, photoWarnings),
      actions: siteActions(site, role(request)),
      auditUrl: hasPermission(role(request), "audit:read")
        ? `/painel/auditoria?alvo_tipo=site&alvo=${site.id}`
        : null,
      notice: message.notice ?? null,
      error: message.error ?? null,
      message: message.form ?? "",
    });
  };

  const renderList = async (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    error: string | null = null,
  ) => {
    const query = (request.query ?? {}) as { estado?: unknown; removido?: unknown };
    const current = statusFromSlug(query.estado);
    const now = ctx.now();
    const [rows, counts] = await Promise.all([listSites(ctx.db, current), countByStatus(ctx.db)]);
    const agents = await agentViews(rows, now);
    return renderPanel(ctx, reply, status, "sites", {
      shell: sessionLayout(ctx, request, "Sites", SITES_PATH),
      tabs: statusTabs(counts, current),
      sites: rows.map((row) => ({ ...siteRow(row, now), agents: agents?.get(row.id) ?? null })),
      agentSearch: agents !== null,
      adapterUrl:
        ctx.adapterOrigins.length > 0 && hasPermission(role(request), "sites:adapters")
          ? ADAPTER_PATH
          : null,
      autoApproval: ctx.approval === "auto",
      pendingUrl: `${SITES_PATH}?estado=${STATUS_SLUGS.pending}`,
      notice: query.removido === "1" ? "Registro do site removido." : null,
      error,
    });
  };

  app.get(SITES_PATH, { config: { permission: "sites:read" } }, async (request, reply) =>
    renderList(request, reply, 200),
  );

  app.get<{ Params: { id: string }; Querystring: { feito?: unknown; revogacao?: unknown } }>(
    `${SITES_PATH}/:id`,
    { config: { permission: "sites:read" } },
    async (request, reply) => {
      const { feito, revogacao } = request.query;
      const shows = feito === "aprovada" || feito === "reativada";
      const releasedOnly = shows && (await loadPublication(ctx.db)).mode === "released";
      const notices = [
        typeof feito === "string" ? NOTICES[feito] : undefined,
        releasedOnly ? RELEASED_ONLY : undefined,
        typeof revogacao === "string" ? REVOCATION_NOTICES[revogacao] : undefined,
      ].filter((text): text is string => typeof text === "string");
      return renderSite(request, reply, request.params.id, 200, {
        notice: notices.length > 0 ? notices.join(" ") : null,
      });
    },
  );

  const done = (reply: FastifyReply, id: string, notice: string, revocation?: string) =>
    reply
      .code(303)
      .header(
        "Location",
        `${SITES_PATH}/${id}?feito=${notice}${revocation ? `&revogacao=${revocation}` : ""}`,
      )
      .send();

  const fail = (request: IdRequest, reply: FastifyReply, err: unknown, form?: string) => {
    if (!(err instanceof SiteError)) throw err;
    return renderSite(request, reply, request.params.id, statusFor(err.code), {
      error: ERROR_MESSAGES[err.code],
      ...(form !== undefined ? { form } : {}),
    });
  };

  /** Mudança de estado; recusar e encerrar tentam revogar a chave em seguida. */
  const statusAction = (
    path: string,
    permission: Permission,
    action: StatusAction,
    notice: string,
  ) =>
    app.post<{ Params: { id: string } }>(
      `${SITES_PATH}/:id/${path}`,
      { config: { permission } },
      async (request, reply) => {
        const message = bodyField(request.body, "message");
        let change: Awaited<ReturnType<typeof changeStatus>>;
        try {
          change = await changeStatus(
            ctx.db,
            requester(request),
            request.params.id,
            action,
            message,
            ctx.now(),
          );
        } catch (err) {
          return fail(request, reply, err, message);
        }
        if (!change.revoke) return done(reply, change.id, notice);
        const outcome = ctx.revocation
          ? await revokeSiteKey(ctx.revocation, change.id, 0, requester(request), ctx.now())
          : null;
        if (outcome && outcome.result !== "revoked") {
          request.log.warn(
            {
              site: change.id,
              result: outcome.result,
              ...("reason" in outcome ? { reason: outcome.reason } : {}),
            },
            "revogação da chave não concluída",
          );
        }
        return done(reply, change.id, notice, revocationNotice(outcome));
      },
    );

  statusAction("aprovar", "sites:approve", "approve", "aprovada");
  statusAction("recusar", "sites:approve", "reject", "recusada");
  statusAction("suspender", "sites:suspend", "suspend", "suspensa");
  statusAction("reativar", "sites:suspend", "reactivate", "reativada");
  statusAction("encerrar", "sites:end", "end", "encerrada");

  app.post<{ Params: { id: string } }>(
    `${SITES_PATH}/:id/ler-agora`,
    { config: { permission: "sites:read_now" } },
    async (request, reply) => {
      try {
        await requestReadNow(ctx.db, requester(request), request.params.id, ctx.now());
      } catch (err) {
        return fail(request, reply, err);
      }
      return done(reply, request.params.id, "leitura");
    },
  );

  // Remover pede confirmação numa página própria (ADR-003, item 2).
  app.get<{ Params: { id: string } }>(
    `${SITES_PATH}/:id/remover`,
    { config: { permission: "sites:delete" } },
    async (request: IdRequest, reply) => {
      const site = await getSite(ctx.db, request.params.id);
      if (!site) return renderList(request, reply, 404, ERROR_MESSAGES.not_found);
      const actions = siteActions(site, role(request));
      if (!actions.removeUrl) {
        return renderSite(request, reply, site.id, 409, {
          error: site.revocationPending
            ? ERROR_MESSAGES.revocation_pending
            : ERROR_MESSAGES.invalid_state,
        });
      }
      const view = siteRow(site, ctx.now());
      return renderPanel(ctx, reply, 200, "site-remove", {
        shell: sessionLayout(ctx, request, `Remover ${view.host}`, SITES_PATH),
        site: view,
        action: actions.removeUrl,
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    `${SITES_PATH}/:id/remover`,
    { config: { permission: "sites:delete" } },
    async (request, reply) => {
      try {
        await deleteSite(ctx.db, requester(request), request.params.id, ctx.now());
      } catch (err) {
        return fail(request, reply, err);
      }
      return reply.code(303).header("Location", `${SITES_PATH}?removido=1`).send();
    },
  );
}
