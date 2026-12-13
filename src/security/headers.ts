import type { FastifyInstance } from "fastify";

/**
 * CSP das páginas públicas (blueprint de backend, http_security). Nenhuma imagem de fora:
 * as fotos são as cópias servidas pela própria vitrine (ADR-011, item 8).
 */
export const PUBLIC_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * CSP do painel: a mesma das páginas públicas (o `data:` é o QR code do TOTP). O painel não
 * carrega nada do tema.
 */
export const PANEL_CSP = PUBLIC_CSP;

/**
 * CSP dos estáticos (/tema/* e /assets/*): isolados em sandbox, sem script
 * (ADR-006, item 3).
 */
export const STATIC_CSP =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:";

const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()";

export interface SecurityHeadersOptions {
  /** Liga o Strict-Transport-Security (PUBLIC_URL com https:). */
  hsts: boolean;
}

/** Cabeçalhos de segurança aplicados a toda resposta, por hook próprio (sem helmet). */
export function registerSecurityHeaders(app: FastifyInstance, options: SecurityHeadersOptions) {
  app.addHook("onSend", async (_request, reply, payload) => {
    // Uma rota pode definir uma CSP mais restrita (os estáticos usam STATIC_CSP).
    if (!reply.hasHeader("Content-Security-Policy")) {
      reply.header("Content-Security-Policy", PUBLIC_CSP);
    }
    reply.header("X-Content-Type-Options", "nosniff");
    // O retorno da conexão usa no-referrer (ADR-008, item 2).
    if (!reply.hasHeader("Referrer-Policy")) {
      reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
    }
    reply.header("Permissions-Policy", PERMISSIONS_POLICY);
    if (options.hsts) {
      reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    return payload;
  });
}
