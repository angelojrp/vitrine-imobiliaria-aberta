import { desc } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { LoadedSession } from "../../auth/sessions.js";
import { hasPermission } from "../../authz/permissions.js";
import { workerState } from "../../db/schema.js";
import { countVisibleOffers } from "../../offers/visibility.js";
import { HEARTBEAT_MAX_AGE_MS } from "../../queue/heartbeat.js";
import { countByStatus } from "../../sites/moderation.js";
import { greeting, timeView } from "../../views/panel.js";
import { type PanelContext, renderPanel, sessionLayout } from "./context.js";

/** Início do painel: saudação, faixa do worker, contadores e avisos do tema. */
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
    const canSeeSites = hasPermission(role, "sites:read");
    const counts = canSeeSites ? await countByStatus(ctx.db) : null;
    const offersOnStorefront = canSeeSites
      ? await countVisibleOffers(ctx.db, {
          staleAfterMs: ctx.siteStaleAfterMs,
          availabilityMaxAgeMs: ctx.availabilityMaxAgeMs,
          now,
        })
      : null;
    return renderPanel(ctx, reply, 200, "home", {
      shell: sessionLayout(ctx, request, "Painel", "/painel"),
      greeting: greeting(now),
      worker: {
        healthy: heartbeat !== null && now.getTime() - heartbeat.getTime() < HEARTBEAT_MAX_AGE_MS,
        heartbeat: timeView(heartbeat, now),
        lastHousekeeping: timeView(latest?.lastHousekeepingAt ?? null, now),
      },
      themeWarnings: ctx.themeWarnings,
      // Os contadores só aparecem para quem pode ver os sites.
      counters: counts
        ? {
            pending: counts.pending,
            approved: counts.approved,
            offers: offersOnStorefront ?? 0,
          }
        : null,
      links: {
        sites: canSeeSites ? "/painel/sites" : null,
        pendingSites: canSeeSites ? "/painel/sites?estado=pendentes" : null,
        approvedSites: canSeeSites ? "/painel/sites?estado=aprovadas" : null,
      },
    });
  });
}
