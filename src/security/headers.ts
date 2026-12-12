import type { FastifyInstance } from "fastify";
import { LOCAL_IMAGE_SOURCES } from "../net/site-url.js";

/** CSP das páginas públicas (blueprint de backend, http_security). */
export const PUBLIC_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' https: data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * CSP das páginas públicas no modo local (ADR-010): acrescenta as fotos `http:` dos sites
 * locais, e só delas. O painel e os estáticos continuam com a CSP de sempre.
 */
export const LOCAL_PUBLIC_CSP = PUBLIC_CSP.replace(
  "img-src 'self' https: data:",
  `img-src 'self' https: data: ${LOCAL_IMAGE_SOURCES.join(" ")}`,
);

/**
 * CSP do painel: a mesma das páginas públicas, com imagens só da vitrine e `data:` (o
 * QR code do TOTP). O painel não carrega nada do tema.
 */
export const PANEL_CSP = PUBLIC_CSP.replace("img-src 'self' https: data:", "img-src 'self' data:");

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
  /** Modo local (FEED_ALLOW_PRIVATE): fotos dos sites locais por `http:`. */
  localMode: boolean;
}

/** Cabeçalhos de segurança aplicados a toda resposta, por hook próprio (sem helmet). */
export function registerSecurityHeaders(app: FastifyInstance, options: SecurityHeadersOptions) {
  const publicCsp = options.localMode ? LOCAL_PUBLIC_CSP : PUBLIC_CSP;
  app.addHook("onSend", async (_request, reply, payload) => {
    // Uma rota pode definir uma CSP mais restrita (os estáticos usam STATIC_CSP).
    if (!reply.hasHeader("Content-Security-Policy")) {
      reply.header("Content-Security-Policy", publicCsp);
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
