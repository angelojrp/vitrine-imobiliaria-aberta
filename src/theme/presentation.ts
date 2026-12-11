import { fileURLToPath } from "node:url";
import type { SiteView } from "../views/page.js";
import type { LoadedTheme, ThemeColors, ThemeIdentity } from "./identity.js";
import { contentVersion, StaticDir } from "./static-files.js";

/** Estáticos embutidos da vitrine (CSS base e favicon padrão), servidos em /assets/. */
export const BUILTIN_ASSETS_DIR = fileURLToPath(new URL("../../assets", import.meta.url));

export const BUILTIN_ASSETS = new StaticDir(BUILTIN_ASSETS_DIR);

export const THEME_STATIC_PREFIX = "/tema/";
export const BUILTIN_ASSETS_PREFIX = "/assets/";

const CSS_VARIABLES: Record<keyof ThemeColors, string> = {
  primary: "--color-primary",
  primaryContrast: "--color-primary-contrast",
  accent: "--color-accent",
  background: "--color-background",
  text: "--color-text",
};

/**
 * /tema.css: as cores do theme.json como variáveis CSS. As cores chegam às páginas
 * só por aqui, nunca por estilo inline (ADR-006, item 2). Os valores já foram
 * validados como #rrggbb.
 */
export function generateThemeCss(colors: ThemeColors): string {
  const lines = (Object.keys(CSS_VARIABLES) as (keyof ThemeColors)[]).map(
    (key) => `  ${CSS_VARIABLES[key]}: ${colors[key]};`,
  );
  return `/* Gerado pela vitrine a partir do theme.json. */\n:root {\n${lines.join("\n")}\n}\n`;
}

/** O que a vitrine monta uma vez, na inicialização, a partir do tema carregado. */
export interface Presentation {
  site: SiteView;
  home: { title: string; intro: string | null; recentLimit: number };
  themeCss: string;
  /** Resolve `asset_url` para arquivos de THEME_DIR/static. */
  themeAssetUrl: (relativePath: string) => string | null;
}

function requireBuiltinUrl(file: string): string {
  const url = BUILTIN_ASSETS.url(BUILTIN_ASSETS_PREFIX, file);
  if (!url) throw new Error(`estático embutido ausente: assets/${file}`);
  return url;
}

function buildSiteView(identity: ThemeIdentity, theme: LoadedTheme, themeCss: string): SiteView {
  const themeUrl = (file: string | null) =>
    file ? theme.staticDir.url(THEME_STATIC_PREFIX, file) : null;
  const stylesheetUrls = [requireBuiltinUrl("base.css"), `/tema.css?v=${contentVersion(themeCss)}`];
  const custom = themeUrl(identity.stylesheet);
  if (custom) stylesheetUrls.push(custom);
  return {
    name: identity.name,
    tagline: identity.tagline,
    logoUrl: themeUrl(identity.logo),
    faviconUrl: themeUrl(identity.favicon) ?? requireBuiltinUrl("favicon.svg"),
    stylesheetUrls,
    footer: { text: identity.footer.text, links: identity.footer.links.map((l) => ({ ...l })) },
    operator: { ...identity.operator },
    legal: {
      privacyUrl: identity.legal.privacyUrl,
      termsUrl: identity.legal.termsUrl,
      adhesionTermsUrl: identity.legal.adhesionTermsUrl,
    },
    madeWithBadge: identity.madeWithBadge,
  };
}

export function buildPresentation(theme: LoadedTheme): Presentation {
  const themeCss = generateThemeCss(theme.identity.colors);
  return {
    site: buildSiteView(theme.identity, theme, themeCss),
    home: { ...theme.identity.home },
    themeCss,
    themeAssetUrl: (file) => theme.staticDir.url(THEME_STATIC_PREFIX, file),
  };
}
