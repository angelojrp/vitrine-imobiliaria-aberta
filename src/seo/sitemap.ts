import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { municipalities, offers, siteConnections } from "../db/schema.js";
import { type VisibilityRule, visibleOfferCondition } from "../offers/visibility.js";
import { typeSlug } from "../search/params.js";

/** Limite do protocolo de sitemaps: 50 mil URLs por arquivo (ADR-004, item 4). */
export const SITEMAP_MAX_URLS = 50_000;

export interface SitemapEntry {
  /** Caminho a partir da raiz (`/sp/campinas`). */
  path: string;
  lastmod: Date | null;
}

const CITY_BUCKETS = sql<string>`${municipalities.state}::text`;

/**
 * Páginas indexáveis com oferta visível (ADR-004, item 4): início, município e município
 * com tipo. `lastmod` é a atualização mais recente entre as ofertas da página. Usa a
 * regra única de visibilidade; oferta, busca e páginas retiradas nunca entram.
 */
export async function listSitemapEntries(db: Db, rule: VisibilityRule): Promise<SitemapEntry[]> {
  const updated = sql<Date | null>`max(coalesce(${offers.sourceUpdatedAt}, ${offers.updatedAt}))`;
  const rows = await db
    .select({
      state: CITY_BUCKETS,
      slug: municipalities.slug,
      type: offers.type,
      updated,
    })
    .from(offers)
    .innerJoin(siteConnections, eq(siteConnections.id, offers.siteId))
    .innerJoin(municipalities, eq(municipalities.code, offers.cityCode))
    .where(visibleOfferCondition(rule))
    .groupBy(municipalities.state, municipalities.slug, offers.type);

  const toDate = (value: Date | string | null): Date | null =>
    value === null ? null : new Date(value);
  const cities = new Map<string, Date | null>();
  const typed: SitemapEntry[] = [];
  let latest: Date | null = null;
  const newest = (a: Date | null, b: Date | null): Date | null =>
    a === null ? b : b === null ? a : a > b ? a : b;
  for (const row of rows) {
    const date = toDate(row.updated);
    const base = `/${row.state.toLowerCase()}/${row.slug}`;
    cities.set(base, newest(cities.get(base) ?? null, date));
    typed.push({ path: `${base}/${typeSlug(row.type)}`, lastmod: date });
    latest = newest(latest, date);
  }
  const cityEntries = [...cities].map(([path, lastmod]) => ({ path, lastmod }));
  const sort = (a: SitemapEntry, b: SitemapEntry) => a.path.localeCompare(b.path);
  return [{ path: "/", lastmod: latest }, ...cityEntries.sort(sort), ...typed.sort(sort)];
}

const XML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};
const xml = (value: string) => value.replace(/[&<>"']/g, (c) => XML_ESCAPES[c] ?? c);

export function renderUrlset(origin: string, entries: SitemapEntry[]): string {
  const urls = entries.map((entry) => {
    const lastmod = entry.lastmod ? `<lastmod>${entry.lastmod.toISOString()}</lastmod>` : "";
    return `<url><loc>${xml(origin + entry.path)}</loc>${lastmod}</url>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

export function renderSitemapIndex(origin: string, parts: number): string {
  const items = Array.from(
    { length: parts },
    (_, i) => `<sitemap><loc>${xml(`${origin}/sitemap-${i + 1}.xml`)}</loc></sitemap>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items.join("\n")}\n</sitemapindex>\n`;
}

/**
 * Sitemap com validade curta em memória. O web e o worker são processos separados, sem
 * canal entre eles; o cache expira sozinho em `ttlMs`, bem abaixo do intervalo entre
 * leituras, e a lista se refaz depois de cada ciclo (ADR-004, item 4). Com `ttlMs` 0, não
 * guarda nada.
 */
export class Sitemap {
  private cached: { at: number; entries: SitemapEntry[] } | null = null;

  constructor(
    private readonly db: Db,
    private readonly rule: () => VisibilityRule,
    private readonly ttlMs: number,
    private readonly maxUrls = SITEMAP_MAX_URLS,
  ) {}

  private async entries(): Promise<SitemapEntry[]> {
    const now = Date.now();
    if (this.cached && this.ttlMs > 0 && now - this.cached.at < this.ttlMs) {
      return this.cached.entries;
    }
    const entries = await listSitemapEntries(this.db, this.rule());
    this.cached = { at: now, entries };
    return entries;
  }

  /** /sitemap.xml: o próprio arquivo, ou o índice quando passa do limite. */
  async root(origin: string): Promise<string> {
    const entries = await this.entries();
    if (entries.length <= this.maxUrls) return renderUrlset(origin, entries);
    return renderSitemapIndex(origin, Math.ceil(entries.length / this.maxUrls));
  }

  /** /sitemap-N.xml (N a partir de 1); null se a parte não existe. */
  async part(origin: string, page: number): Promise<string | null> {
    const entries = await this.entries();
    if (entries.length <= this.maxUrls) return null;
    const slice = entries.slice((page - 1) * this.maxUrls, page * this.maxUrls);
    return slice.length === 0 ? null : renderUrlset(origin, slice);
  }
}
