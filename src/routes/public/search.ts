import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Liquid } from "liquidjs";
import type { Db } from "../../db/client.js";
import type { PropertyType } from "../../db/schema.js";
import type { VisibilityRule } from "../../offers/visibility.js";
import {
  decodeCursor,
  lookup,
  parseSearchRequest,
  type SearchCriteria,
  type SortKey,
  searchQuery,
  TYPE_SLUGS,
} from "../../search/params.js";
import {
  type CityList,
  type CityRef,
  countSearchOffers,
  findCityByCode,
  findCityBySlug,
  hasVisibleOffers,
  type SearchPage,
  searchOffers,
  suggestOffers,
} from "../../search/query.js";
import type { PageContext } from "../../views/page.js";
import { buildSearchPage, searchHeading } from "../../views/search.js";

export interface SearchRouteOptions {
  db: Db;
  engine: Liquid;
  pageContext: (currentPath: string) => PageContext;
  /** Regra de visibilidade do momento (SITE_STALE_AFTER, AVAILABILITY_MAX_AGE e o relógio). */
  visibility: () => VisibilityRule;
  cities: CityList;
  /** SEARCH_TEXT_ENABLED: desligada, `q` é removido por um 301 (ADR-001, item 7). */
  searchTextEnabled: boolean;
}

/** Filtros que o caminho fixa nas páginas por município (ADR-004, item 2). */
interface PathFilters {
  basePath: string;
  city: CityRef | null;
  type: PropertyType | null;
}

/** Sigla da UF na URL: duas letras minúsculas (ADR-004, item 2). */
const UF = /^[a-z]{2}$/;

/**
 * GET /busca e GET /<uf>/<municipio>[/<tipo>] (ADR-004), renderizadas no servidor. As
 * três rotas usam a mesma consulta (src/search/query.ts) e o mesmo template; só o
 * município e o tipo vêm do caminho em vez da query.
 */
export async function searchRoutes(app: FastifyInstance, options: SearchRouteOptions) {
  const { db, engine, pageContext, visibility, cities, searchTextEnabled } = options;

  async function render(request: FastifyRequest, reply: FastifyReply, path: PathFilters) {
    const [rawPath = "/", rawQuery] = request.url.split("?");
    const query = (request.query ?? {}) as Record<string, unknown>;

    // Busca textual desligada: a mesma busca, sem q (301, para o link antigo não quebrar).
    if (!searchTextEnabled && "q" in query) {
      const rest = new URLSearchParams(rawQuery ?? "");
      rest.delete("q");
      const target = rest.size > 0 ? `${rawPath}?${rest.toString()}` : rawPath;
      return reply.redirect(target, 301);
    }

    const parsed = parseSearchRequest(query, searchTextEnabled);
    const criteria: SearchCriteria = {
      ...parsed.criteria,
      cityCode: path.city ? path.city.code : parsed.criteria.cityCode,
      type: path.type ?? parsed.criteria.type,
    };
    const sort: SortKey =
      parsed.sort === "relevance" && !criteria.q
        ? "recent"
        : (parsed.sort ?? (criteria.q ? "relevance" : "recent"));
    const cursor = decodeCursor(parsed.cursor, sort);
    const rule = visibility();

    // O total usa as mesmas condições, sem cursor; corre junto com a página.
    const [page, total] = await Promise.all([
      searchOffers(db, { criteria, sort, cursor, rule }),
      countSearchOffers(db, criteria, rule),
    ]);
    const suggestions: SearchPage["rows"] =
      page.rows.length === 0 && criteria.q && cursor === null
        ? await suggestOffers(db, criteria, rule)
        : [];

    const city =
      path.city ??
      (criteria.cityCode !== null ? await findCityByCode(db, criteria.cityCode) : null);
    const omit: ("city" | "type")[] = [];
    if (path.city) omit.push("city");
    if (path.type) omit.push("type");
    const link = (cursorValue: string | null) => {
      // A ordenação padrão fica fora da URL; a escolhida pelo visitante, não.
      const qs = searchQuery(criteria, { sort: parsed.sort, cursor: cursorValue, omit });
      return qs ? `${path.basePath}?${qs}` : path.basePath;
    };

    // /busca nunca é indexada; as páginas por município só quando limpas (ADR-004, item 2).
    const noindex = path.basePath === "/busca" || rawQuery !== undefined;
    const context = pageContext(rawPath);
    // A canônica é sempre a página sem parâmetros (a primeira, sem filtros extras).
    const canonicalUrl = context.publicUrl ? `${context.publicUrl}${path.basePath}` : undefined;
    const data = buildSearchPage(context, {
      criteria,
      sort,
      city: city ? { code: city.code, name: city.name, state: city.state } : null,
      cities: await cities.list(),
      results: page.rows,
      total,
      suggestions,
      prevUrl:
        page.prev !== null || (cursor !== null && page.rows.length === 0) ? link(page.prev) : null,
      nextUrl: page.next !== null ? link(page.next) : null,
      basePath: path.basePath,
      omit,
      explicitSort: parsed.sort,
      heading: searchHeading(criteria, city),
      seo: { noindex, ...(canonicalUrl ? { canonicalUrl } : {}) },
    });
    const html = await engine.renderFile("search", data);
    return reply.type("text/html; charset=utf-8").send(html);
  }

  app.get("/busca", async (request, reply) =>
    render(request, reply, { basePath: "/busca", city: null, type: null }),
  );

  app.get<{ Params: { uf: string; municipio: string } }>(
    "/:uf/:municipio",
    async (request, reply) => {
      const { uf, municipio } = request.params;
      const city = UF.test(uf) ? await findCityBySlug(db, uf, municipio) : null;
      if (!city || !(await hasVisibleOffers(db, city.code, null, visibility()))) {
        return reply.callNotFound();
      }
      return render(request, reply, { basePath: `/${uf}/${municipio}`, city, type: null });
    },
  );

  app.get<{ Params: { uf: string; municipio: string; tipo: string } }>(
    "/:uf/:municipio/:tipo",
    async (request, reply) => {
      const { uf, municipio, tipo } = request.params;
      const type = lookup(TYPE_SLUGS, tipo);
      const city = UF.test(uf) && type ? await findCityBySlug(db, uf, municipio) : null;
      if (!city || !type || !(await hasVisibleOffers(db, city.code, type, visibility()))) {
        return reply.callNotFound();
      }
      return render(request, reply, {
        basePath: `/${uf}/${municipio}/${tipo}`,
        city,
        type,
      });
    },
  );
}
