import type { FastifyInstance } from "fastify";
import { ACTOR_LABELS, AUDIT_ACTIONS, listAudit } from "../../audit/log.js";
import { listAccounts } from "../../auth/accounts.js";
import { formatDate } from "../../views/panel.js";
import { type PanelContext, renderPanel, sessionLayout } from "./context.js";

/** Consulta da auditoria (ADR-002, item 6), só com `audit:read`: paginada e filtrável. */

const AUDIT_PATH = "/painel/auditoria";

type Query = Record<string, unknown>;

function text(query: Query, name: string, max = 100): string | null {
  const value = query[name];
  return typeof value === "string" && value !== "" && value.length <= max ? value : null;
}

function detailsText(details: Record<string, unknown>): string {
  return Object.entries(details)
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(" · ");
}

export async function auditRoutes(app: FastifyInstance, ctx: PanelContext) {
  app.get<{ Querystring: Query }>(
    AUDIT_PATH,
    { config: { permission: "audit:read" } },
    async (request, reply) => {
      const query = request.query ?? {};
      const before = text(query, "antes", 20);
      const filter = {
        actor: text(query, "ator"),
        action: text(query, "acao"),
        targetType: text(query, "alvo_tipo", 40),
        targetId: text(query, "alvo", 100),
        before: before && /^\d{1,18}$/.test(before) ? Number(before) : null,
      };
      const [page, accountList] = await Promise.all([
        listAudit(ctx.db, filter),
        listAccounts(ctx.db),
      ]);
      const nextParams = new URLSearchParams();
      if (filter.actor) nextParams.set("ator", filter.actor);
      if (filter.action) nextParams.set("acao", filter.action);
      if (filter.targetType) nextParams.set("alvo_tipo", filter.targetType);
      if (filter.targetId) nextParams.set("alvo", filter.targetId);
      if (page.nextBefore !== null) nextParams.set("antes", String(page.nextBefore));

      return renderPanel(ctx, reply, 200, "audit", {
        shell: sessionLayout(ctx, request, "Auditoria", AUDIT_PATH),
        rows: page.rows.map((row) => ({
          id: row.id,
          at: formatDate(row.at),
          actor:
            row.actorKind === "account"
              ? (row.actorUsername ?? "(conta removida)")
              : ACTOR_LABELS[row.actorKind],
          action: AUDIT_ACTIONS[row.action as keyof typeof AUDIT_ACTIONS] ?? row.action,
          target: row.targetType ? `${row.targetType} ${row.targetId ?? ""}`.trim() : null,
          targetUrl:
            row.targetType === "account" && row.targetId
              ? `${AUDIT_PATH}?alvo_tipo=account&alvo=${encodeURIComponent(row.targetId)}`
              : null,
          ip: row.ip,
          details: detailsText(row.details),
        })),
        filters: {
          action: AUDIT_PATH,
          actor: filter.actor ?? "",
          actionValue: filter.action ?? "",
          targetType: filter.targetType ?? "",
          targetId: filter.targetId ?? "",
          actors: [
            ...accountList.map((a) => ({ value: a.id, label: a.username })),
            ...Object.entries(ACTOR_LABELS).map(([value, label]) => ({ value, label })),
          ],
          actions: Object.entries(AUDIT_ACTIONS).map(([value, label]) => ({ value, label })),
        },
        nextUrl: page.nextBefore !== null ? `${AUDIT_PATH}?${nextParams.toString()}` : null,
      });
    },
  );
}
