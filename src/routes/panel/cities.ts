import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { LoadedSession } from "../../auth/sessions.js";
import { countByCity } from "../../cities/counts.js";
import {
  changePublicationMode,
  changePublicationThreshold,
  closeCity,
  getCity,
  PublicationError,
  type PublicationRequester,
  releaseCity,
} from "../../cities/publication.js";
import {
  CITIES_PATH,
  CITY_ACTION_SLUGS,
  type CityAction,
  citiesView,
  cityConfirmView,
  MODE_LABELS,
  MODE_PATH,
  modeConfirmView,
  modeFromSlug,
  THRESHOLD_PATH,
} from "../../views/panel-cities.js";
import { bodyField, clientIp, type PanelContext, renderPanel, sessionLayout } from "./context.js";

/**
 * Publicação por município no painel (ADR-013, #132), só com `cities:manage`. Liberar,
 * fechar e mudar o modo pedem confirmação numa página própria; o limite, que não muda o que
 * aparece, é salvo direto. A auditoria é das funções de src/cities/publication.ts.
 */

const INVALID_THRESHOLD =
  "Informe números inteiros a partir de 1: até 1.000 anunciantes e 100.000 ofertas. O limite não mudou.";

interface Message {
  notice?: string | null;
  error?: string | null;
  /** O que foi digitado no limite e recusado. */
  typed?: { advertisers: string; offers: string };
}

function requester(request: FastifyRequest): PublicationRequester {
  const session = request.panelSession as LoadedSession;
  return { kind: "account", accountId: session.account.id, ip: clientIp(request) };
}

/** O código do IBGE do caminho; o que não é número é um município que não existe. */
function cityCode(value: string): number {
  return /^\d{1,9}$/.test(value) ? Number(value) : Number.NaN;
}

/** Só dígitos: o resto vira NaN, que a função de domínio recusa. */
function thresholdNumber(value: string): number {
  return /^\d{1,9}$/.test(value.trim()) ? Number(value) : Number.NaN;
}

export async function cityRoutes(app: FastifyInstance, ctx: PanelContext) {
  const config = { permission: "cities:manage" } as const;

  const counts = () =>
    countByCity(ctx.db, {
      staleAfterMs: ctx.siteStaleAfterMs,
      availabilityMaxAgeMs: ctx.availabilityMaxAgeMs,
      now: ctx.now(),
    });

  const renderList = async (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    message: Message = {},
  ) => {
    const view = citiesView(await counts());
    return renderPanel(ctx, reply, status, "cities", {
      shell: sessionLayout(ctx, request, "Municípios", CITIES_PATH),
      ...view,
      thresholdAction: THRESHOLD_PATH,
      form: message.typed ?? view.threshold,
      notice: message.notice ?? null,
      error: message.error ?? null,
    });
  };

  const notFound = (request: FastifyRequest, reply: FastifyReply) =>
    renderList(request, reply, 404, { error: "Município não encontrado." });

  const done = (reply: FastifyReply, notice: string, code?: number) =>
    reply
      .code(303)
      .header("Location", `${CITIES_PATH}?feito=${notice}${code ? `&municipio=${code}` : ""}`)
      .send();

  /** O aviso depois do redirecionamento, montado a partir do que o banco diz agora. */
  const noticeFor = async (done: unknown, code: unknown): Promise<string | null> => {
    if (done === "limite") return "Limite de referência salvo.";
    if (done === "modo") return "Modo de publicação alterado. Vale na próxima requisição.";
    if (done === "igual") return "Nada mudou: o valor já era esse.";
    if (typeof done !== "string" || typeof code !== "string") return null;
    const city = await getCity(ctx.db, cityCode(code));
    if (!city) return null;
    const label = `${city.name} (${city.state})`;
    if (done === "liberado") return `${label} liberado.`;
    if (done === "fechado") return `${label} fechado.`;
    return null;
  };

  app.get<{ Querystring: { feito?: unknown; municipio?: unknown } }>(
    CITIES_PATH,
    { config },
    async (request, reply) => {
      const { feito, municipio } = request.query;
      return renderList(request, reply, 200, { notice: await noticeFor(feito, municipio) });
    },
  );

  app.post(THRESHOLD_PATH, { config }, async (request, reply) => {
    const typed = {
      advertisers: bodyField(request.body, "advertisers") ?? "",
      offers: bodyField(request.body, "offers") ?? "",
    };
    try {
      const changed = await changePublicationThreshold(
        ctx.db,
        requester(request),
        {
          advertisers: thresholdNumber(typed.advertisers),
          offers: thresholdNumber(typed.offers),
        },
        ctx.now(),
      );
      return done(reply, changed ? "limite" : "igual");
    } catch (err) {
      if (!(err instanceof PublicationError)) throw err;
      return renderList(request, reply, 400, { error: INVALID_THRESHOLD, typed });
    }
  });

  app.get<{ Querystring: { modo?: unknown } }>(MODE_PATH, { config }, async (request, reply) => {
    const mode = modeFromSlug(request.query.modo);
    const current = await counts();
    if (!mode || mode === current.mode)
      return reply.code(303).header("Location", CITIES_PATH).send();
    return renderPanel(ctx, reply, 200, "publication-mode", {
      shell: sessionLayout(ctx, request, `Modo ${MODE_LABELS[mode].toLowerCase()}`, MODE_PATH),
      backUrl: CITIES_PATH,
      confirm: modeConfirmView(current, mode),
    });
  });

  app.post(MODE_PATH, { config }, async (request, reply) => {
    const mode = modeFromSlug(bodyField(request.body, "mode"));
    if (!mode) return renderList(request, reply, 400, { error: "Modo de publicação inválido." });
    const changed = await changePublicationMode(ctx.db, requester(request), mode, ctx.now());
    return done(reply, changed ? "modo" : "igual");
  });

  /** Liberar e fechar: a confirmação (GET) e o envio (POST) da mesma ação. */
  const cityAction = (action: CityAction) => {
    const path = `${CITIES_PATH}/:code/${CITY_ACTION_SLUGS[action]}`;

    app.get<{ Params: { code: string } }>(path, { config }, async (request, reply) => {
      const code = cityCode(request.params.code);
      const city = await getCity(ctx.db, code);
      if (!city) return notFound(request, reply);
      const current = await counts();
      const released = current.cities.some((entry) => entry.code === code && entry.released);
      if (released === (action === "release")) {
        return renderList(request, reply, 409, {
          error: `${city.name} (${city.state}) já está ${released ? "liberado" : "fechado"}.`,
        });
      }
      const confirm = cityConfirmView({ code, ...city }, current, action);
      return renderPanel(ctx, reply, 200, "city-confirm", {
        shell: sessionLayout(ctx, request, confirm.label, CITIES_PATH),
        backUrl: CITIES_PATH,
        confirm,
      });
    });

    app.post<{ Params: { code: string } }>(path, { config }, async (request, reply) => {
      const code = cityCode(request.params.code);
      const change = action === "release" ? releaseCity : closeCity;
      try {
        const changed = await change(ctx.db, requester(request), code, ctx.now());
        if (!changed) return done(reply, "igual");
      } catch (err) {
        if (!(err instanceof PublicationError)) throw err;
        return notFound(request, reply);
      }
      return done(reply, action === "release" ? "liberado" : "fechado", code);
    });
  };

  cityAction("release");
  cityAction("close");
}
