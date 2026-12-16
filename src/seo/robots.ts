/**
 * robots.txt (ADR-004, item 4): aponta o sitemap e bloqueia o painel. Não bloqueia /busca,
 * porque o buscador precisa ler o `noindex` da página. `disallowAll` bloqueia tudo
 * (homologação).
 */
export function renderRobots(origin: string, disallowAll: boolean): string {
  if (disallowAll) return "User-agent: *\nDisallow: /\n";
  return `User-agent: *\nDisallow: /painel\n\nSitemap: ${origin}/sitemap.xml\n`;
}
