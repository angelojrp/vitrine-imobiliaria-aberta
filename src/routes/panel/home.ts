import { desc } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { LoadedSession } from "../../auth/sessions.js";
import { hasPermission } from "../../authz/permissions.js";
import { workerState } from "../../db/schema.js";
import { HEARTBEAT_MAX_AGE_MS } from "../../queue/heartbeat.js";
import { formatDate } from "../../views/panel.js";
import { type PanelContext, renderPanel, sessionLayout } from "./context.js";

/** Início do painel: estado do worker, avisos do tema e atalhos permitidos ao papel. */
export async function homeRoutes(app: FastifyInstance, ctx: PanelContext) {
  app.get("/painel", { config: { authenticated: true } }, async (request, reply) => {
    const session = request.panelSession as LoadedSession;
    const [latest] = await ctx.db
      .select({
        heartbeatAt: workerState.heartbeatAt,
        lastHousekeepingAt: workerState.lastHousekeepingAt,
      })
      .from(workerState)
      .orderBy(desc(workerState.heartbeatAt))
      .limit(1);
    const now = ctx.now();
    const heartbeat = latest?.heartbeatAt ?? null;
    const role = session.account.role;
    return renderPanel(ctx, reply, 200, "home", {
      shell: sessionLayout(ctx, request, "Painel", "/painel"),
      worker: {
        healthy: heartbeat !== null && now.getTime() - heartbeat.getTime() < HEARTBEAT_MAX_AGE_MS,
        heartbeatAt: formatDate(heartbeat),
        lastHousekeepingAt: formatDate(latest?.lastHousekeepingAt ?? null),
      },
      themeWarnings: ctx.themeWarnings,
      links: {
        accounts: hasPermission(role, "accounts:manage") ? "/painel/contas" : null,
        audit: hasPermission(role, "audit:read") ? "/painel/auditoria" : null,
      },
    });
  });
}
