import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import Type, { type TSchema } from "typebox";
import Value from "typebox/value";
import { isCompatibleApi, parseApiVersion, THEME_API_VERSION } from "./api.js";
import { AA_NON_TEXT, AA_TEXT, contrastRatio } from "./contrast.js";
import { contrastFailures, isThemeColorVariable } from "./derived.js";
import { extensionOf, StaticDir } from "./static-files.js";

/**
 * Identidade do tema (theme.json, ADR-006 item 2). Cada campo é validado sozinho: um
 * campo inválido é ignorado com aviso e o padrão do tema embutido vale no lugar dele.
 */

export interface ThemeColors {
  primary: string;
  primaryContrast: string;
  accent: string;
  background: string;
  text: string;
}

export interface ThemeLink {
  label: string;
  url: string;
}

export interface ThemeIdentity {
  name: string;
  tagline: string | null;
  colors: ThemeColors;
  /** Caminhos relativos a THEME_DIR/static, já conferidos. */
  logo: string | null;
  favicon: string | null;
  stylesheet: string | null;
  /** `recentLimit`: quantas ofertas recentes o início recebe (1.4, #61); 0 desliga. */
  home: { title: string; intro: string | null; recentLimit: number };
  footer: { text: string | null; links: ThemeLink[] };
  operator: {
    name: string | null;
    email: string | null;
    whatsappUrl: string | null;
    url: string | null;
  };
  legal: ThemeLegal;
  madeWithBadge: boolean;
}

/**
 * Documentos legais. `privacyUrl` é a política de privacidade (também a `policy_uri`
 * do documento do cliente, ADR-008); `adhesionTermsUrl` e `adhesionTermsVersion` são
 * o termo de adesão que o corretor aceita em /conectar.
 */
export interface ThemeLegal {
  privacyUrl: string | null;
  termsUrl: string | null;
  adhesionTermsUrl: string | null;
  adhesionTermsVersion: string | null;
}

/**
 * Templates só do tema, sem versão embutida: os textos legais são do operador
 * (modelos em docs/modelos/). A vitrine os serve em rotas públicas.
 */
export const LEGAL_PAGES = {
  privacy: { template: "legal/privacy", path: "/privacidade" },
  adhesionTerms: { template: "legal/adhesion-terms", path: "/termo-de-adesao" },
} as const;

export type LegalPage = keyof typeof LEGAL_PAGES;

export interface LoadedTheme {
  identity: ThemeIdentity;
  /** THEME_DIR, ou null sem tema do operador. */
  themeDir: string | null;
  /** Usa THEME_DIR/templates: só com theme.json e themeApi compatível. */
  templatesEnabled: boolean;
  /** Estáticos do tema (THEME_DIR/static). */
  staticDir: StaticDir;
  /** Páginas legais que o tema traz em templates/legal/ (servidas pela vitrine). */
  legalPages: Record<LegalPage, boolean>;
  /** Avisos para o log de inicialização (e, quando existir, o painel). */
  warnings: string[];
}

/**
 * Tema padrão com a identidade visual do Imobiliária Aberta (#57): azul petróleo, fundo
 * areia e destaque âmbar, com contraste WCAG AA (texto 4,5:1; foco 3:1). Os mesmos
 * valores estão em assets/base.css.
 */
export const DEFAULT_COLORS: Readonly<ThemeColors> = {
  primary: "#1f5f8b",
  primaryContrast: "#ffffff",
  accent: "#a15c07",
  background: "#f7f5f1",
  text: "#1c1a17",
};

/** Nome padrão do tema embutido; não se apresenta como site oficial do projeto. */
export const DEFAULT_SITE_NAME = "Vitrine regional de imóveis";

/** Ofertas recentes do início quando o theme.json não diz (1.4, #61). */
export const DEFAULT_HOME_RECENT_LIMIT = 6;
/** Teto de `home.recentLimit`: o início não é a busca. */
export const MAX_HOME_RECENT_LIMIT = 24;

export function defaultIdentity(): ThemeIdentity {
  return {
    name: DEFAULT_SITE_NAME,
    tagline: null,
    colors: { ...DEFAULT_COLORS },
    logo: null,
    favicon: null,
    stylesheet: null,
    home: { title: "Imóveis da região", intro: null, recentLimit: DEFAULT_HOME_RECENT_LIMIT },
    footer: { text: null, links: [] },
    operator: { name: null, email: null, whatsappUrl: null, url: null },
    legal: { privacyUrl: null, termsUrl: null, adhesionTermsUrl: null, adhesionTermsVersion: null },
    madeWithBadge: true,
  };
}

const Text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const Color = Type.String({ pattern: "^#[0-9a-fA-F]{6}$" });
const UrlText = Text(500);

const LinkSchema = Type.Object({ label: Text(60), url: UrlText }, { additionalProperties: false });

const FIELD_SCHEMAS = {
  themeApi: Type.String({ pattern: "^\\d+\\.\\d+$" }),
  name: Text(60),
  tagline: Text(160),
  colors: Type.Object({}),
  logo: Text(200),
  favicon: Text(200),
  stylesheet: Text(200),
  home: Type.Object(
    {
      title: Type.Optional(Text(120)),
      intro: Type.Optional(Text(600)),
      recentLimit: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_HOME_RECENT_LIMIT })),
    },
    { additionalProperties: false },
  ),
  footer: Type.Object(
    {
      text: Type.Optional(Text(300)),
      links: Type.Optional(Type.Array(LinkSchema, { maxItems: 10 })),
    },
    { additionalProperties: false },
  ),
  operator: Type.Object(
    {
      name: Type.Optional(Text(100)),
      email: Type.Optional(
        Type.String({ maxLength: 254, pattern: '^[^\\s@<>"]+@[^\\s@<>"]+\\.[^\\s@<>"]+$' }),
      ),
      whatsapp: Type.Optional(Type.String({ pattern: "^\\+?[0-9 ().-]{8,24}$" })),
      url: Type.Optional(UrlText),
    },
    { additionalProperties: false },
  ),
  legal: Type.Object(
    {
      privacyUrl: Type.Optional(UrlText),
      termsUrl: Type.Optional(UrlText),
      adhesionTermsUrl: Type.Optional(UrlText),
      adhesionTermsVersion: Type.Optional(
        Type.String({ minLength: 1, maxLength: 40, pattern: "^[0-9A-Za-z][0-9A-Za-z._-]*$" }),
      ),
    },
    { additionalProperties: false },
  ),
  madeWithBadge: Type.Boolean(),
} satisfies Record<string, TSchema>;

type FieldName = keyof typeof FIELD_SCHEMAS;

const IMAGE_EXTENSIONS = {
  logo: new Set(["png", "webp", "svg"]),
  favicon: new Set(["ico", "png", "svg"]),
  stylesheet: new Set(["css"]),
};

/**
 * URL aceita no theme.json: `https:` ou caminho relativo à vitrine (`/privacidade`).
 * Recusa `javascript:`, `data:`, `http:`, `//host` e qualquer outro esquema.
 */
export function safeThemeUrl(value: string): string | null {
  if (/[\s\0]/.test(value)) return null;
  if (value.startsWith("/")) return value.startsWith("//") || value.includes("\\") ? null : value;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** WhatsApp do operador para https://wa.me/<dígitos>. */
export function whatsappUrl(phone: string): string | null {
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 8 && digits.length <= 15 ? `https://wa.me/${digits}` : null;
}

function checkContrast(colors: ThemeColors, warnings: string[]): void {
  const pairs: [keyof ThemeColors, keyof ThemeColors, number, string][] = [
    ["text", "background", AA_TEXT, "texto"],
    ["primary", "background", AA_TEXT, "links"],
    ["primaryContrast", "primary", AA_TEXT, "botões"],
    ["accent", "background", AA_NON_TEXT, "indicador de foco"],
  ];
  for (const [fg, bg, minimum, use] of pairs) {
    const ratio = contrastRatio(colors[fg], colors[bg]);
    if (ratio < minimum) {
      warnings.push(
        `theme.json: colors.${fg} sobre colors.${bg} (${use}) tem contraste ${ratio.toFixed(2)}:1, abaixo do WCAG AA (${minimum}:1)`,
      );
    }
  }
  // As derivadas do base.css (texto secundário, rodapé, selos...) saem das cinco cores e
  // podem reprovar mesmo quando as cinco passam. Os pares só de cores do theme.json já
  // foram conferidos acima.
  for (const failure of contrastFailures(colors)) {
    if (isThemeColorVariable(failure.foreground) && isThemeColorVariable(failure.background)) {
      continue;
    }
    warnings.push(
      `theme.json: no tema padrão, --${failure.foreground} sobre --${failure.background} (${failure.use}), derivadas das cores do theme.json, tem contraste ${failure.ratio.toFixed(2)}:1, abaixo do WCAG AA (${failure.minimum}:1); ajuste as cores (veja as paletas prontas do guia do tema)`,
    );
  }
}

function readThemeJson(file: string, warnings: string[]): Record<string, unknown> | null {
  if (!existsSync(file)) {
    warnings.push("theme.json não encontrado: templates do tema ignorados, identidade padrão");
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    warnings.push("theme.json: o conteúdo deve ser um objeto JSON; identidade padrão");
  } catch {
    warnings.push("theme.json: JSON inválido; templates do tema ignorados, identidade padrão");
  }
  return null;
}

/** Aplica os campos válidos do theme.json sobre a identidade padrão. */
export function resolveIdentity(
  raw: Record<string, unknown>,
  staticDir: StaticDir,
  warnings: string[],
): ThemeIdentity {
  const identity = defaultIdentity();
  const valid = (field: FieldName): boolean => {
    if (!(field in raw)) return false;
    if (Value.Check(FIELD_SCHEMAS[field], raw[field])) return true;
    warnings.push(`theme.json: campo ${field} inválido, ignorado`);
    return false;
  };
  const url = (field: string, value: string | undefined): string | null => {
    if (value === undefined) return null;
    const safe = safeThemeUrl(value);
    if (safe === null) warnings.push(`theme.json: ${field} precisa ser https: ou caminho relativo`);
    return safe;
  };

  for (const key of Object.keys(raw)) {
    if (!(key in FIELD_SCHEMAS)) warnings.push(`theme.json: campo desconhecido ${key}, ignorado`);
  }

  if (valid("name")) identity.name = raw.name as string;
  if (valid("tagline")) identity.tagline = raw.tagline as string;

  if (valid("colors")) {
    const colors = raw.colors as Record<string, unknown>;
    for (const [key, value] of Object.entries(colors)) {
      if (!(key in DEFAULT_COLORS)) {
        warnings.push(`theme.json: cor desconhecida colors.${key}, ignorada`);
      } else if (Value.Check(Color, value)) {
        identity.colors[key as keyof ThemeColors] = (value as string).toLowerCase();
      } else {
        warnings.push(`theme.json: colors.${key} precisa ser #rrggbb, ignorada`);
      }
    }
  }

  for (const field of ["logo", "favicon", "stylesheet"] as const) {
    if (!valid(field)) continue;
    const file = raw[field] as string;
    if (!IMAGE_EXTENSIONS[field].has(extensionOf(file))) {
      warnings.push(
        `theme.json: ${field} aceita só ${[...IMAGE_EXTENSIONS[field]].join(", ")}, ignorado`,
      );
    } else if (staticDir.resolve(file) === null) {
      warnings.push(`theme.json: ${field} não encontrado em static/ ou caminho recusado`);
    } else {
      identity[field] = file;
    }
  }

  if (valid("home")) {
    const home = raw.home as { title?: string; intro?: string; recentLimit?: number };
    if (home.title) identity.home.title = home.title;
    identity.home.intro = home.intro ?? null;
    if (home.recentLimit !== undefined) identity.home.recentLimit = home.recentLimit;
  }

  if (valid("footer")) {
    const footer = raw.footer as { text?: string; links?: ThemeLink[] };
    identity.footer.text = footer.text ?? null;
    identity.footer.links = (footer.links ?? []).flatMap((link, i) => {
      const safe = url(`footer.links[${i}].url`, link.url);
      return safe ? [{ label: link.label, url: safe }] : [];
    });
  }

  if (valid("operator")) {
    const operator = raw.operator as {
      name?: string;
      email?: string;
      whatsapp?: string;
      url?: string;
    };
    identity.operator = {
      name: operator.name ?? null,
      email: operator.email ?? null,
      whatsappUrl: operator.whatsapp ? whatsappUrl(operator.whatsapp) : null,
      url: url("operator.url", operator.url),
    };
    if (operator.whatsapp && !identity.operator.whatsappUrl) {
      warnings.push("theme.json: operator.whatsapp precisa ter de 8 a 15 dígitos, ignorado");
    }
  }

  if (valid("legal")) {
    const legal = raw.legal as {
      privacyUrl?: string;
      termsUrl?: string;
      adhesionTermsUrl?: string;
      adhesionTermsVersion?: string;
    };
    identity.legal = {
      privacyUrl: url("legal.privacyUrl", legal.privacyUrl),
      termsUrl: url("legal.termsUrl", legal.termsUrl),
      adhesionTermsUrl: url("legal.adhesionTermsUrl", legal.adhesionTermsUrl),
      adhesionTermsVersion: legal.adhesionTermsVersion ?? null,
    };
  }

  if (valid("madeWithBadge")) identity.madeWithBadge = raw.madeWithBadge as boolean;

  checkContrast(identity.colors, warnings);
  return identity;
}

/**
 * Carrega o tema do operador na inicialização. Nunca derruba a vitrine: sem
 * theme.json, com JSON inválido ou com themeApi incompatível, os templates do tema
 * são ignorados e valem os embutidos; a identidade e os estáticos válidos continuam.
 */
export function loadTheme(themeDir: string | null): LoadedTheme {
  const warnings: string[] = [];
  const noLegalPages = { privacy: false, adhesionTerms: false };
  if (!themeDir) {
    return {
      identity: defaultIdentity(),
      themeDir: null,
      templatesEnabled: false,
      staticDir: new StaticDir(null),
      legalPages: noLegalPages,
      warnings,
    };
  }

  const staticDir = new StaticDir(path.join(themeDir, "static"));
  const raw = readThemeJson(path.join(themeDir, "theme.json"), warnings);
  if (!raw) {
    return {
      identity: defaultIdentity(),
      themeDir,
      templatesEnabled: false,
      staticDir,
      legalPages: noLegalPages,
      warnings,
    };
  }

  let templatesEnabled = false;
  const themeApi = raw.themeApi;
  if (typeof themeApi !== "string" || parseApiVersion(themeApi) === null) {
    warnings.push(
      `theme.json: themeApi ausente ou inválida (use "${THEME_API_VERSION}"); templates do tema ignorados`,
    );
  } else if (!isCompatibleApi(themeApi)) {
    warnings.push(
      `tema incompatível: themeApi ${themeApi}, a vitrine oferece ${THEME_API_VERSION}; templates do tema ignorados, identidade e estáticos mantidos`,
    );
  } else {
    templatesEnabled = true;
  }

  const identity = resolveIdentity(raw, staticDir, warnings);
  const legalPages = findLegalPages(themeDir, templatesEnabled);
  applyLegalPages(identity.legal, legalPages, warnings);
  return { identity, themeDir, templatesEnabled, staticDir, legalPages, warnings };
}

function findLegalPages(themeDir: string, templatesEnabled: boolean): Record<LegalPage, boolean> {
  const has = (page: LegalPage) =>
    templatesEnabled &&
    existsSync(path.join(themeDir, "templates", `${LEGAL_PAGES[page].template}.liquid`));
  return { privacy: has("privacy"), adhesionTerms: has("adhesionTerms") };
}

/**
 * Sem URL no theme.json, a página legal do tema vale como a URL; uma URL que aponta
 * para a rota da vitrine sem o template correspondente gera aviso.
 */
function applyLegalPages(
  legal: ThemeLegal,
  pages: Record<LegalPage, boolean>,
  warnings: string[],
): void {
  const fields = { privacy: "privacyUrl", adhesionTerms: "adhesionTermsUrl" } as const;
  for (const page of Object.keys(LEGAL_PAGES) as LegalPage[]) {
    const field = fields[page];
    const { template, path: route } = LEGAL_PAGES[page];
    if (legal[field] === null && pages[page]) legal[field] = route;
    if (legal[field] === route && !pages[page]) {
      warnings.push(
        `theme.json: legal.${field} aponta para ${route}, mas o tema não tem templates/${template}.liquid (a página responde 404)`,
      );
    }
  }
  if (legal.adhesionTermsUrl !== null && legal.adhesionTermsVersion === null) {
    warnings.push("theme.json: informe legal.adhesionTermsVersion, a versão do termo de adesão");
  }
}
