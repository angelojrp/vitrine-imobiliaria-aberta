import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { LoadedSession } from "../../auth/sessions.js";
import { hasPermission } from "../../authz/permissions.js";
import { MAX_TERMS_LENGTH } from "../../db/schema.js";
import { findPlaceholders, renderTermsHtml } from "../../terms/markdown.js";
import { termsModel } from "../../terms/model.js";
import {
  getTermsVersion,
  listTermsVersions,
  loadEditable,
  publishDraft,
  saveDraft,
  TermsError,
  type TermsErrorCode,
} from "../../terms/store.js";
import { timeView } from "../../views/panel.js";
import {
  editableView,
  PANEL_TERMS_PATH,
  TERMS_REVIEW_PATH,
  termsInForce,
  termsVersionRow,
} from "../../views/panel-terms.js";
import { bodyField, clientIp, type PanelContext, renderPanel, sessionLayout } from "./context.js";

/**
 * Termo de adesão (ADR-012): editar o rascunho, revisar e publicar, só com `terms:manage`.
 * O texto de uma versão publicada abre com `sites:read`, para quem modera os sites ver o
 * que cada conexão aceitou.
 */

/** O texto codificado no formulário ocupa até 9 bytes por caractere. */
const DRAFT_BODY_LIMIT = 512 * 1024;

const ERRORS: Record<TermsErrorCode, { status: number; message: string }> = {
  empty: { status: 400, message: "Escreva o texto do termo." },
  too_long: {
    status: 400,
    message: `O termo pode ter até ${MAX_TERMS_LENGTH.toLocaleString("pt-BR")} caracteres.`,
  },
  conflict: {
    status: 409,
    message: "O termo mudou enquanto esta página estava aberta. Nada foi publicado.",
  },
  no_draft: { status: 409, message: "Não há rascunho para publicar." },
  not_reviewed: { status: 400, message: "Confirme que o texto foi revisado." },
  placeholders: { status: 409, message: "Ainda há campos do modelo por preencher." },
  unchanged: { status: 409, message: "O rascunho é igual ao termo publicado." },
};

const EDIT_CONFLICT =
  "Outra pessoa mudou o termo enquanto você editava, e o seu texto não foi salvo. Ele está abaixo: salvar de novo substitui o que ela gravou.";

export async function termsRoutes(app: FastifyInstance, ctx: PanelContext) {
  const editable = () => loadEditable(ctx.db, termsModel(ctx.themeLegal.privacyUrl));

  const actor = (request: FastifyRequest) => ({
    kind: "account" as const,
    accountId: (request.panelSession as LoadedSession).account.id,
    ip: clientIp(request),
  });

  const renderEdit = async (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    message: {
      notice?: string;
      error?: string;
      /** O texto recusado, com o ponto de partida que a tela deve levar no próximo envio. */
      typed?: { body: string; base?: string };
    } = {},
  ) => {
    const now = ctx.now();
    const [terms, published, versions] = await Promise.all([
      editable(),
      ctx.terms.read(),
      listTermsVersions(ctx.db),
    ]);
    const inForce = termsInForce(published, ctx.themeLegal);
    const form = editableView(terms, now);
    return renderPanel(ctx, reply, status, "terms", {
      shell: sessionLayout(ctx, request, "Termo de adesão", PANEL_TERMS_PATH),
      action: PANEL_TERMS_PATH,
      reviewUrl: TERMS_REVIEW_PATH,
      form: { ...form, ...message.typed, maxLength: MAX_TERMS_LENGTH },
      placeholders: terms.origin === "draft" ? findPlaceholders(terms.body) : [],
      inForce,
      privacyMissing: ctx.themeLegal.privacyUrl === null,
      versions: versions.map((row) => termsVersionRow(row, inForce, now)),
      notice: message.notice ?? null,
      error: message.error ?? null,
    });
  };

  const renderReview = async (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    error: string | null = null,
  ) => {
    const [terms, published] = await Promise.all([editable(), ctx.terms.read()]);
    if (terms.origin !== "draft") {
      if (error) return renderEdit(request, reply, status, { error });
      return reply.code(303).header("Location", PANEL_TERMS_PATH).send();
    }
    const placeholders = findPlaceholders(terms.body);
    const unchanged = published?.body === terms.body;
    return renderPanel(ctx, reply, status, "terms-review", {
      shell: sessionLayout(ctx, request, "Publicar o termo", TERMS_REVIEW_PATH),
      action: TERMS_REVIEW_PATH,
      editUrl: PANEL_TERMS_PATH,
      draft: editableView(terms, ctx.now()),
      contentHtml: renderTermsHtml(terms.body),
      placeholders,
      unchanged,
      canPublish: placeholders.length === 0 && !unchanged,
      inForce: termsInForce(published, ctx.themeLegal),
      error,
    });
  };

  app.get<{ Querystring: { feito?: unknown } }>(
    PANEL_TERMS_PATH,
    { config: { permission: "terms:manage" } },
    async (request, reply) => {
      const done = request.query.feito;
      const notice =
        done === "salvo"
          ? "Rascunho salvo. O termo em vigor não mudou."
          : done === "publicado"
            ? "Termo publicado. Quem conectar um site a partir de agora aceita a versão nova."
            : undefined;
      return renderEdit(request, reply, 200, notice ? { notice } : {});
    },
  );

  app.post(
    PANEL_TERMS_PATH,
    { config: { permission: "terms:manage" }, bodyLimit: DRAFT_BODY_LIMIT },
    async (request, reply) => {
      const body = bodyField(request.body, "body") ?? "";
      const base = bodyField(request.body, "base") ?? "";
      try {
        await saveDraft(ctx.db, { body, base, actor: actor(request) }, ctx.now());
      } catch (err) {
        if (!(err instanceof TermsError)) throw err;
        const { status, message } = ERRORS[err.code];
        // Só o aviso de conflito autoriza a substituir o que outra pessoa gravou: nos outros
        // erros, o formulário volta com o ponto de partida que veio dele.
        return err.code === "conflict"
          ? renderEdit(request, reply, status, { error: EDIT_CONFLICT, typed: { body } })
          : renderEdit(request, reply, status, { error: message, typed: { body, base } });
      }
      const next =
        bodyField(request.body, "next") === "review"
          ? TERMS_REVIEW_PATH
          : `${PANEL_TERMS_PATH}?feito=salvo`;
      return reply.code(303).header("Location", next).send();
    },
  );

  app.get(TERMS_REVIEW_PATH, { config: { permission: "terms:manage" } }, async (request, reply) =>
    renderReview(request, reply, 200),
  );

  app.post(
    TERMS_REVIEW_PATH,
    { config: { permission: "terms:manage" } },
    async (request, reply) => {
      try {
        const version = await publishDraft(
          ctx.db,
          {
            base: bodyField(request.body, "base") ?? "",
            reviewed: bodyField(request.body, "reviewed") === "1",
            actor: actor(request),
            themeVersion: ctx.themeLegal.adhesionTermsVersion,
          },
          ctx.now(),
        );
        request.log.info({ version }, "termo de adesão publicado");
      } catch (err) {
        if (!(err instanceof TermsError)) throw err;
        const { status, message } = ERRORS[err.code];
        return renderReview(request, reply, status, message);
      }
      // O rodapé e o menu das páginas públicas passam a usar a versão nova.
      await ctx.terms.read();
      return reply.code(303).header("Location", `${PANEL_TERMS_PATH}?feito=publicado`).send();
    },
  );

  app.get<{ Params: { version: string } }>(
    `${PANEL_TERMS_PATH}/versoes/:version`,
    { config: { permission: "sites:read" } },
    async (request, reply) => {
      const terms = await getTermsVersion(ctx.db, request.params.version);
      if (!terms) return reply.callNotFound();
      const published = await ctx.terms.read();
      const { role } = (request.panelSession as LoadedSession).account;
      return renderPanel(ctx, reply, 200, "terms-version", {
        shell: sessionLayout(
          ctx,
          request,
          `Termo de adesão, versão ${terms.version}`,
          `${PANEL_TERMS_PATH}/versoes`,
        ),
        backUrl: hasPermission(role, "terms:manage") ? PANEL_TERMS_PATH : null,
        terms: {
          version: terms.version,
          publishedAt: timeView(terms.publishedAt, ctx.now()),
          publishedBy: terms.publishedBy,
          current: terms.version === published?.version,
          contentHtml: renderTermsHtml(terms.body),
        },
      });
    },
  );
}
