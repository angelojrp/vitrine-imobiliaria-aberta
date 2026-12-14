import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  AccountError,
  type AccountErrorCode,
  activationUrl,
  blockAccount,
  changeRole,
  createAccount,
  getAccount,
  listAccounts,
  type Requester,
  resetAccess,
  resetSecondFactor,
  unblockAccount,
} from "../../auth/accounts.js";
import type { LoadedSession } from "../../auth/sessions.js";
import { accountRow, ROLE_OPTIONS } from "../../views/panel.js";
import {
  bodyField,
  clientIp,
  type PanelContext,
  panelAccess,
  renderPanel,
  sessionLayout,
} from "./context.js";

/**
 * Gestão de contas (ADR-002, item 4), só com `accounts:manage`. O link de ativação
 * aparece uma única vez, na resposta que o gerou, e o admin o entrega em mãos.
 */

const ACCOUNTS_PATH = "/painel/contas";

const ERROR_MESSAGES: Record<AccountErrorCode, string> = {
  invalid_username:
    "Use de 3 a 64 caracteres: letras minúsculas sem acento, números, ponto, hífen ou sublinhado, começando por letra ou número.",
  invalid_display_name: "O nome pode ter até 100 caracteres, sem caracteres de controle.",
  invalid_role: "Escolha um papel válido.",
  username_taken: "Já existe uma conta com esse nome de usuário.",
  not_found: "Conta não encontrada.",
  self_action: "Você não pode fazer isso com a própria conta.",
  last_admin:
    "Esta é a última conta de administrador ativa: ela não pode ser bloqueada nem rebaixada.",
  blocked: "A conta está bloqueada. Desbloqueie antes.",
  not_blocked: "A conta não está bloqueada.",
  same_role: "A conta já tem esse papel.",
  managed_by_idp: "As contas e os papéis vêm do provedor de identidade: mude lá.",
  not_linked: "A conta não está vinculada ao provedor de identidade.",
};

const NOTICES: Record<string, string> = {
  bloqueada: "Conta bloqueada. As sessões dela foram encerradas.",
  desbloqueada: "Conta desbloqueada.",
  papel: "Papel alterado. As sessões da conta foram encerradas.",
  codigo:
    "Código apagado e sessões encerradas. Na próxima entrada pelo provedor, a pessoa cadastra o código de novo.",
};

function requester(request: FastifyRequest): Requester {
  const session = request.panelSession as LoadedSession;
  return { kind: "account", accountId: session.account.id, ip: clientIp(request) };
}

function statusFor(code: AccountErrorCode): number {
  if (code === "not_found") return 404;
  if (code === "username_taken" || code === "last_admin" || code === "blocked") return 409;
  if (code === "managed_by_idp" || code === "not_linked") return 409;
  if (code === "not_blocked" || code === "same_role" || code === "self_action") return 409;
  return 400;
}

export async function accountRoutes(app: FastifyInstance, ctx: PanelContext) {
  const access = panelAccess(ctx);
  /** Com OIDC_ROLE_CLAIM, a conta nasce na entrada e o papel vem do provedor. */
  const fromIdp = access === "oidc_claim";

  const renderList = async (
    request: FastifyRequest,
    reply: FastifyReply,
    status: number,
    form: { username?: string; displayName?: string; role?: string; error?: string | null } = {},
  ) => {
    const rows = await listAccounts(ctx.db);
    return renderPanel(ctx, reply, status, "accounts", {
      shell: sessionLayout(ctx, request, "Contas", ACCOUNTS_PATH),
      accounts: rows.map(accountRow),
      roles: ROLE_OPTIONS,
      access,
      form: {
        action: ACCOUNTS_PATH,
        username: form.username ?? "",
        displayName: form.displayName ?? "",
        role: form.role ?? "operator",
        error: form.error ?? null,
      },
    });
  };

  const renderAccount = async (
    request: FastifyRequest,
    reply: FastifyReply,
    id: string,
    status: number,
    message: { notice?: string | null; error?: string | null } = {},
  ) => {
    const account = await getAccount(ctx.db, id);
    if (!account) return renderList(request, reply, 404, { error: ERROR_MESSAGES.not_found });
    const self = (request.panelSession as LoadedSession).account.id === account.id;
    const base = `${ACCOUNTS_PATH}/${account.id}`;
    return renderPanel(ctx, reply, status, "account", {
      shell: sessionLayout(ctx, request, account.username, ACCOUNTS_PATH),
      account: accountRow(account),
      access,
      self,
      // Ações que fazem sentido para o estado da conta; o servidor confere de novo.
      actions: {
        blockUrl: !self && account.status !== "blocked" ? `${base}/bloquear` : null,
        unblockUrl: account.status === "blocked" ? `${base}/desbloquear` : null,
        resetUrl:
          !self && account.status !== "blocked" && (!fromIdp || account.linked)
            ? `${base}/redefinir`
            : null,
        roleUrl: !self && !(fromIdp && account.roleSource === "claim") ? `${base}/papel` : null,
      },
      roles: ROLE_OPTIONS.filter((option) => option.value !== account.role),
      notice: message.notice ?? null,
      error: message.error ?? null,
    });
  };

  const renderLink = (
    request: FastifyRequest,
    reply: FastifyReply,
    account: { id: string; username: string },
    token: string,
    reason: "created" | "reset",
  ) =>
    renderPanel(ctx, reply, 200, "account-link", {
      shell: sessionLayout(ctx, request, "Link de ativação", ACCOUNTS_PATH),
      account: { username: account.username, url: `${ACCOUNTS_PATH}/${account.id}` },
      reason,
      link: activationUrl(ctx.publicUrl, token),
    });

  app.get(ACCOUNTS_PATH, { config: { permission: "accounts:manage" } }, async (request, reply) =>
    renderList(request, reply, 200),
  );

  app.post(ACCOUNTS_PATH, { config: { permission: "accounts:manage" } }, async (request, reply) => {
    const username = bodyField(request.body, "username") ?? "";
    const displayName = bodyField(request.body, "display_name") ?? "";
    const role = bodyField(request.body, "role") ?? "";
    try {
      const created = await createAccount(
        ctx.db,
        { username, displayName, role, requester: requester(request) },
        ctx.now(),
        access,
      );
      return renderLink(request, reply, created, created.activationToken, "created");
    } catch (err) {
      if (!(err instanceof AccountError)) throw err;
      return renderList(request, reply, statusFor(err.code), {
        username,
        displayName,
        role,
        error: ERROR_MESSAGES[err.code],
      });
    }
  });

  app.get<{ Params: { id: string }; Querystring: { feito?: unknown } }>(
    `${ACCOUNTS_PATH}/:id`,
    { config: { permission: "accounts:manage" } },
    async (request, reply) => {
      const done = request.query.feito;
      const notice = typeof done === "string" ? (NOTICES[done] ?? null) : null;
      return renderAccount(request, reply, request.params.id, 200, { notice });
    },
  );

  /** Ação sobre a conta: executa, e em caso de sucesso volta para a página dela. */
  const action = (
    path: string,
    notice: string,
    run: (request: FastifyRequest<{ Params: { id: string } }>) => Promise<unknown>,
  ) =>
    app.post<{ Params: { id: string } }>(
      `${ACCOUNTS_PATH}/:id/${path}`,
      { config: { permission: "accounts:manage" } },
      async (request, reply) => {
        try {
          await run(request);
        } catch (err) {
          if (!(err instanceof AccountError)) throw err;
          return renderAccount(request, reply, request.params.id, statusFor(err.code), {
            error: ERROR_MESSAGES[err.code],
          });
        }
        return reply
          .code(303)
          .header("Location", `${ACCOUNTS_PATH}/${request.params.id}?feito=${notice}`)
          .send();
      },
    );

  action("bloquear", "bloqueada", (request) =>
    blockAccount(ctx.db, requester(request), request.params.id, ctx.now()),
  );
  action("desbloquear", "desbloqueada", (request) =>
    unblockAccount(ctx.db, requester(request), request.params.id, ctx.now()),
  );
  action("papel", "papel", (request) =>
    changeRole(
      ctx.db,
      requester(request),
      request.params.id,
      bodyField(request.body, "role"),
      ctx.now(),
      access,
    ),
  );

  app.post<{ Params: { id: string } }>(
    `${ACCOUNTS_PATH}/:id/redefinir`,
    { config: { permission: "accounts:manage" } },
    async (request, reply) => {
      const account = await getAccount(ctx.db, request.params.id);
      if (!account) return renderList(request, reply, 404, { error: ERROR_MESSAGES.not_found });
      try {
        if (fromIdp) {
          await resetSecondFactor(ctx.db, requester(request), account.id, ctx.now());
          return reply
            .code(303)
            .header("Location", `${ACCOUNTS_PATH}/${account.id}?feito=codigo`)
            .send();
        }
        const token = await resetAccess(ctx.db, requester(request), account.id, ctx.now(), access);
        return renderLink(request, reply, account, token, "reset");
      } catch (err) {
        if (!(err instanceof AccountError)) throw err;
        return renderAccount(request, reply, account.id, statusFor(err.code), {
          error: ERROR_MESSAGES[err.code],
        });
      }
    },
  );
}
