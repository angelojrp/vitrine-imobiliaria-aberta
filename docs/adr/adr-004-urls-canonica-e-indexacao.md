# ADR-004 — URLs, canônica e indexação das páginas públicas

- **Status:** Aceito
- **Data:** 2026-12-09
- **Deciders:** angelojrp (dono do produto)
- **Escopo:** backend
- **Relacionado:** [ADR-001](adr-001-hospedagem-e-stack.md) (item 7), [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md), [ADR-005](adr-005-municipios-pela-tabela-do-ibge.md), issue [#15](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/15), issues [#6](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/6), [#7](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/7) e [#8](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/8). O [ADR-013](adr-013-publicacao-por-municipio.md) ajusta os itens 2 e 4: no modo "só os liberados", o município não liberado responde `404` e fica fora do sitemap, como um município sem oferta visível

---

## Contexto

A página da oferta na vitrine repete o anúncio que está no site do corretor (`url` da oferta no feed v1): título, descrição, fotos e preço. A #8 pedia para avaliar `rel=canonical` ou um link explícito para a página original, "para não concorrer com o site do corretor", e registrar a escolha.

As forças em jogo:

- **Princípio do projeto.** "Cada site continua sendo do corretor" (README). A vitrine leva o visitante de volta ao site ou ao WhatsApp dele.
- **Conteúdo duplicado.** Com duas páginas iguais, o buscador escolhe uma. Uma vitrine com muitos sites pode ficar acima do site do corretor para o próprio anúncio dele.
- **Conteúdo próprio da vitrine.** O que só a vitrine tem é a reunião das ofertas por município e por tipo ("apartamentos em Campinas"). É por aí que o portal regional ganha visitas.
- **URLs estáveis** (#8) e páginas de busca com filtros, que geram combinações sem fim.

---

## Decisão

### 1. Canônica da oferta no site do corretor

- A página da oferta declara `<link rel="canonical">` com a **`url` da oferta no feed**. Esse endereço é validado na gravação: `https:` e no mesmo domínio da URL cadastrada do site. [Nota do [ADR-010](adr-010-sites-locais-por-http.md): no modo local, também `http:` de um host local.]
- A página traz também um link visível "Ver no site do anunciante" para o mesmo endereço.
- Os **dados estruturados** schema.org continuam na página da oferta, com o `url` do anúncio original, como pede a #8.
- O **sitemap não lista ofertas**.

### 2. A vitrine indexa as páginas por município e por tipo

| Página | Caminho | Indexação |
| --- | --- | --- |
| Início | `/` | `index` |
| Município | `/<uf>/<municipio>` (ex.: `/sp/campinas`) | `index`, canônica própria |
| Município e tipo | `/<uf>/<municipio>/<tipo>` (ex.: `/sp/campinas/apartamentos`) | `index`, canônica própria |
| Busca com filtros | `/busca?…` | `noindex, follow` |
| Qualquer página com parâmetros além dos da paginação, ou a partir da segunda página | — | `noindex, follow`, canônica na primeira página sem parâmetros |
| Oferta | `/imovel/<slug>` | Canônica no site do corretor (item 1) |
| Oferta retirada | `/imovel/<slug>` | `410` (ADR-003) |

- `<uf>` é a sigla em minúsculas e `<municipio>` é o slug da tabela do IBGE ([ADR-005](adr-005-municipios-pela-tabela-do-ibge.md)). `<tipo>` vem da lista fixa `casas`, `apartamentos`, `terrenos`, `comerciais` e `rurais`, que corresponde aos tipos do feed v1 (`house`, `apartment`, `land`, `commercial`, `rural`).
- Um município ou tipo **sem oferta visível** responde `404`, para não criar páginas vazias indexáveis.
- No primeiro nível do caminho, dois caracteres só são aceitos se forem uma UF válida. Os caminhos fixos (`/busca`, `/imovel`, `/painel`, `/tema`, `/assets`, `/sitemap.xml`, `/robots.txt`, `/healthz`) nunca têm dois caracteres.
- Os caminhos públicos ficam em português, porque são lidos por visitantes e buscadores. Os identificadores de código e os campos dos modelos de visão continuam em inglês.

### 3. URL da oferta

- O slug é `<titulo-normalizado>-<id-curto>`, em que o id curto é derivado do `id` interno da oferta, que é estável (ADR-003, item 1). A rota procura a oferta pelo id curto. Se o título mudou e o slug do endereço ficou diferente, a rota responde `301` para o slug atual.
- A finalidade não entra no caminho. Venda e aluguel do mesmo imóvel são duas ofertas no feed (`propertyId`), e cada uma tem a própria página.

### 4. Sitemap e robots

- O `sitemap.xml` lista o início e as páginas por município e por município e tipo que têm oferta visível, com `lastmod` igual à atualização mais recente entre as ofertas da página. Ele é gerado a partir das colunas de consulta, com cache que expira ao fim de cada ciclo de leitura. Se passar de 50 mil URLs, vira um índice de sitemaps.
- O `robots.txt` aponta o sitemap e bloqueia `/painel`. Ele não bloqueia `/busca`, porque o buscador precisa ler o `noindex` da página. A variável `ROBOTS_DISALLOW_ALL=true` bloqueia tudo, para homologação.

---

## Alternativas consideradas

### A — Canônica própria e link ao original — *rejeitada porque* põe a vitrine para disputar o buscador com o site do corretor pelo mesmo anúncio. Isso contraria o princípio do projeto e é um mau argumento de venda para o corretor.

### B — `noindex` na página da oferta — *rejeitada porque* o buscador deixa de seguir os sinais da página. A canônica no corretor transfere esses sinais para o site dele, que é o objetivo.

### C — Decidir só na #8 — *rejeitada porque* a escolha muda o sitemap, as rotas e o critério de aceite da #8. O blueprint precisa dela antes do esqueleto.

### D — Busca com filtros indexável — *rejeitada porque* gera combinações sem fim de preço e texto. As páginas por município e tipo cobrem as buscas que interessam aos buscadores.

---

## Consequências

### Positivas

- A vitrine não concorre com o corretor pelo anúncio dele e reforça o site dele nos buscadores.
- O portal ganha visitas pelo conteúdo que só ele tem: as ofertas reunidas por município e tipo.
- O sitemap fica pequeno e estável. As páginas de município mudam menos que as ofertas.

### Negativas / trade-offs

- As páginas de oferta da vitrine quase não aparecem nos buscadores. O tráfego de cauda longa ("apartamento 3 quartos no Cambuí") vai para o site do corretor.
- Se a `url` da oferta no feed estiver errada, a canônica aponta para um endereço errado. A validação de domínio reduz esse risco.
- A #8 muda: o critério "o sitemap lista só ofertas ativas" passa a ser "o sitemap lista as páginas por município e por tipo com ofertas visíveis".

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#6](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/6) | Rotas `/busca` (`noindex`) e `/<uf>/<municipio>[/<tipo>]`, com `404` para página sem oferta. |
| [#7](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/7) | Rota `/imovel/<slug>` com `301` para o slug atual, canônica e link para o site do corretor. |
| [#8](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/8) | Sitemap das páginas por município e tipo, `robots.txt` e dados estruturados com o `url` original. A issue deve ser atualizada. |

---

## Riscos

- **Pouco tráfego vindo dos buscadores.** Se as páginas por município e tipo não bastarem, um novo ADR pode rever a canônica, por exemplo com conteúdo próprio da vitrine na página da oferta.
- **Mudança de interpretação dos buscadores sobre canônica entre domínios.** Ela é suportada hoje. Se deixar de ser, o `noindex` (alternativa B) é o plano de recuo.
