# Handbook tema

Guia prático para os templates públicos, o tema embutido, os modelos de visão e a criação de temas por quem opera uma vitrine. Fonte normativa: [`../blueprint/blueprint-tema.yaml`](../blueprint/blueprint-tema.yaml). Leia este handbook **antes** de mexer em `templates/public/`, `assets/` ou `src/views/`, ou de criar um tema.

> **Status:** a #86 abriu a API 1.9 (épico #84): a busca filtra por mínimo de quartos (`quartos_min`). A #134 a completou: `/conectar` avisa sobre a busca por agentes de IA (`connect.agentSearch`). A #82 subiu a API para 1.8: a página do termo de adesão publicado no painel (`adhesion-terms`). A #129 subiu a API para 1.7: a faixa de fotos da oferta recebe o foco do teclado. A #53 subiu a API para 1.6: os links de contato da oferta abrem numa nova aba. A #80 subiu a API para 1.5: as fotos passam a ser as cópias da vitrine, com `variants` e `srcset` (ADR-011). A #60 trouxe os ajustes do celular (menu e filtros em `<details>`, faixa de fotos com `scroll-snap` e barra fixa de contato, sem JavaScript). A #61 completou a API 1.4 com as ofertas recentes, o destaque e os tipos no início, o total e a trilha da busca e da oferta, a contagem de fotos do cartão e o `home.recentLimit` do `theme.json`. A #59 trouxe a página da oferta da 1.4 (mosaico de fotos, fatos-chave, "Quanto custa por mês", condições com ícone, localização com a frase da precisão e contato fixo na rolagem). A #58 trouxe a busca da 1.4 (filtros em cartão, chips, cartão de oferta com estado sem foto, paginação com texto central). A #57 abriu a API 1.4 (épico #55): o tema padrão segue a identidade visual do Imobiliária Aberta (Figtree, tokens com derivadas por `color-mix()`, cabeçalho com faixa, rodapé escuro, componentes e o destaque do início), e `home.cities` ganhou `code`. A #6 subiu a API para 1.3, com a busca (`search`, os partials `offer-card` e `pagination` e os filtros no `search-form`). A #7 subiu a API para 1.2, com a página da oferta (`offer`, `gone` e os partials `gallery` e `contact`). A #33 subiu a API para 1.1, com as páginas de conexão dos sites (`connect`, `connect-redirect`, `connect-result`) e as páginas legais do tema (`templates/legal/`). A #9 implementou a versão 1.0 da API do tema: `theme.json` validado (`src/theme/identity.ts`), conferência de `themeApi`, `/tema.css`, `/tema/*` e `/assets/*` isolados, os filtros, o tema padrão (`templates/public/` e `assets/`) e o teste que compara `page` e `home` com o catálogo. O guia para quem opera a vitrine é [Como criar e manter um tema](../../docs/tema.md).

---

## 1. Como o tema funciona

O tema muda a aparência sem fork ([ADR-001](../../docs/adr/adr-001-hospedagem-e-stack.md), item 2; [ADR-006](../../docs/adr/adr-006-contrato-do-tema.md)):

```text
theme/                  # THEME_DIR, montado somente leitura no serviço web
├── theme.json          # identidade e versão da API ("themeApi": "1.0")
├── templates/          # só os .liquid que você quer sobrescrever
└── static/             # logo, favicon, CSS, imagens e fontes, servidos em /tema/
```

Para cada template, a vitrine procura primeiro em `theme/templates/` e depois nos embutidos. Sobrescreva **só** o que precisa: cada template sobrescrito deixa de receber as melhorias do embutido.

Sem `theme.json`, ou com `themeApi` ausente ou incompatível, a vitrine ignora `theme/templates/` e usa os embutidos. A identidade e os estáticos válidos continuam valendo. O `theme.json` e os estáticos são lidos na inicialização: mudou o tema, reinicie o `web`.

---

## 2. Criar um tema (passo a passo)

1. Crie `theme/theme.json` com `themeApi`, `name`, `colors` e `logo`. Os campos estão no blueprint, em `theme_json`, e explicados em [Como criar e manter um tema](../../docs/tema.md#2-o-themejson). Há um exemplo completo em [`docs/exemplos/tema/`](../../docs/exemplos/tema/theme.json).
2. Ponha o logo e o favicon em `theme/static/`.
3. Para ajustes visuais, crie um CSS em `static/` e aponte-o em `stylesheet`. Prefira CSS a sobrescrever templates.
4. Se precisar mudar a estrutura de uma página, copie o template embutido para `theme/templates/` com o **mesmo nome** e edite a cópia.
5. Reinicie o serviço `web` e confira o log de inicialização: campos inválidos do `theme.json` e tema incompatível aparecem ali e no painel.
6. A cada atualização da vitrine, leia nas notas da versão a lista de templates embutidos que mudaram e compare com os que você sobrescreveu.

---

## 3. Versão da API do tema

| Mudança na vitrine | Versão da API | O que acontece com o seu tema |
| --- | --- | --- |
| Novo template, campo ou filtro | MINOR (1.0 → 1.1) | Continua funcionando |
| Campo, template ou filtro removido ou renomeado | MAJOR (1.x → 2.0), com versão maior da vitrine | Os templates do tema são ignorados até você atualizá-los. A identidade e os estáticos continuam valendo |

Compatível = mesmo MAJOR, e o MINOR declarado pelo tema é menor ou igual ao da vitrine.

**Para quem contribui com a vitrine:** mudar um modelo de visão ou um template embutido é mudar a API do tema. Atualize o catálogo do blueprint, a versão da API e as notas no mesmo PR.

---

## 4. O que o template recebe

Cada página recebe `page` (identidade, SEO, navegação e modo da busca) e o modelo da própria página (`home`, `search`, `offer`, `gone`, `connect`, `redirect` ou `result`). `not-found`, `error` e as páginas legais (`legal/privacy`, `legal/adhesion-terms`) recebem só `page`; `adhesion-terms` (1.8) recebe `page` e `terms`. O catálogo completo está em `view_models`, no blueprint.

Páginas de conexão (1.1, [ADR-008](../../docs/adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)):

| Template | Recebe | Cuidados |
| --- | --- | --- |
| `connect.liquid` | `page`, `connect` | Formulário `POST` comum, sem script. O checkbox `terms` leva `connect.terms.version`. Com `connect.confirmHost`, o endereço vai num campo `hidden` e a página pergunta "Conectar o site X à vitrine?". Mostre `connect.error` (título, mensagem e o que fazer) quando houver. (1.9, #134) Com `connect.agentSearch`, avise que as ofertas liberadas podem aparecer em agentes de IA |
| `connect-redirect.liquid` | `page`, `redirect` | Página de passagem: a vitrine manda o cabeçalho `Refresh`; o template traz o link para `redirect.url` |
| `connect-result.liquid` | `page`, `result` | Sucesso: `result.message` e `result.nextStep`. Falha: `result.message`, `result.nextStep`, `result.errorCode` e o link `result.retryUrl` |
| `adhesion-terms.liquid` | `page`, `terms` | (1.8, [ADR-012](../../docs/adr/adr-012-termo-de-adesao-no-painel.md)) O termo publicado no painel, em `/termo-de-adesao`. Mostre `terms.version` e imprima `terms.contentHtml` com `raw`. Sem termo no painel, vale o `legal/adhesion-terms.liquid` do tema |

Páginas da oferta (1.2, [ADR-004](../../docs/adr/adr-004-urls-canonica-e-indexacao.md)):

| Template | Recebe | Cuidados |
| --- | --- | --- |
| `offer.liquid` | `page`, `offer` | (1.4, #61) A trilha vem pronta em `offer.breadcrumbs` (Início › município › tipo › título). Trate `null` em tudo que é opcional (descrição, características, fotos, `responsible`, coordenadas). `offer.location` já vem na precisão informada: mostre só o que vier, sem montar endereço, e diga até onde o anunciante informou (`offer.location.precision`). Sem `offer.responsible`, mostre `offer.advertiser`. (1.4) Bloco sem dado não aparece, nem o título: sem condomínio e sem IPTU, nada de "Quanto custa por mês". O total mensal é somado no template com `offer.condoFeeCents`, `offer.iptuMonthlyCents` e, no aluguel (`offer.purpose == "rent"`), `offer.priceCents`; mostre o aviso de que os valores são do anunciante |
| `gone.liquid` | `page`, `gone` | Responde `410`. Mostre o link `gone.searchUrl`; `cityUrl` e `typeUrl` podem ser `null`. (1.4) Mesmo visual da página da oferta |
| `partials/gallery.liquid` | `photos`, `title` | (1.5) Cópias da vitrine, com `srcset`, `sizes`, `loading="lazy"` e `width`/`height`. (1.4) Mosaico com a principal e duas menores; o botão "Ver N fotos" é uma âncora (`#galeria-completa`), sem script. (1.4, #60) No celular o mosaico some e a lista completa rola na horizontal com `scroll-snap`; a lista é sempre renderizada (com até três fotos leva `gallery-full-short`). (1.7, #129) Com mais de uma foto, a lista leva `tabindex="0"` e `aria-label`, para o teclado alcançar e rolar a faixa, e sempre `role="list"`; repita os atributos ao sobrescrever |
| `partials/contact.liquid` | `offer` | Só `offer.contact` e `offer.advertiser`: nunca formulário nem número da vitrine. (1.4) Fixo na rolagem; o selo "Disponível" só com `offer.availabilityCheckedAtLabel`. (1.4, #60) No celular há também a barra fixa `contact-bar` (preço, responsável, WhatsApp); o CSS reserva espaço no fim da página, então não a remova ao sobrescrever sem tirar o `body:has(.contact-bar)`. (1.6, #53) Todos os links de contato, inclusive os da barra, abrem numa nova aba: `target="_blank"` com `rel="noopener"`, **sem** `noreferrer` (o corretor precisa ver a vitrine como origem), e "(abre numa nova aba)" dentro do link, visível ou em `.visually-hidden` (WCAG G201) |

**Fotos na API 1.5** ([ADR-011](../../docs/adr/adr-011-copia-local-das-fotos.md), #80): as fotos são cópias servidas pela própria vitrine em `/fotos/`. Cada foto (`OfferCard.photo` e `offer.photos[]`) traz `variants` e `srcset`, e `url`, `width` e `height` continuam valendo (a versão de 800 px). Use `srcset` com um `sizes` que corresponda à largura real da foto no seu layout; o `partials/offer-card` aceita `sizes` no `render` para os cartões fora da grade. A CSP não libera imagens de outra origem: ponha as do tema em `static/`. As regras estão em `local_photos` do [blueprint de tema](../blueprint/blueprint-tema.yaml).

Início (1.4, #57):

| Template | Recebe | Cuidados |
| --- | --- | --- |
| `home.liquid` | `page`, `home` | O destaque procura a imagem opcional `static/inicio.webp` e depois `static/inicio.jpg` com `asset_url` (vazio quando não existe); a imagem é decorativa (`alt=""`). Os municípios vêm em cartões com `offerCount`. (1.4, #61) Sem a imagem, o destaque mostra `home.featured` (pode ser `null`) com o `partials/offer-card`; `home.recentOffers` pode trazer a mesma oferta do destaque, então compare `offer.url` para não repetir. `home.types` traz `label`, `offerCount` e a `url` pronta da busca. Seção sem dado não aparece |
| `partials/search-form.liquid` com `home` | `page`, `home` | Formulário do destaque: texto (só com `page.search.textEnabled`), finalidade (`finalidade` vazio, `venda` ou `aluguel`), `tipo` (lista fixa do ADR-004), `municipio` (`home.cities[].code`, só quando há municípios) e `preco_max` |
| `partials/header.liquid` | `page` | (1.4, #60) O menu é um `<details class="nav-menu">` com o botão "Menu", sem script; a partir de 52rem o CSS mostra a lista direto (`::details-content`). Faixa com `page.site.tagline` (só quando existe), menu com `aria-current="page"` comparando `page.nav.currentPath` e o link "Anuncie seu imóvel" só com `page.nav.connectUrl` |
| `partials/footer.liquid` | `page` | Grupos operador, corretores e legal; um grupo sem link não aparece. O selo só com `page.site.madeWithBadge` |

Busca (1.3, [ADR-004](../../docs/adr/adr-004-urls-canonica-e-indexacao.md)): o mesmo `search.liquid` atende `/busca` e `/<uf>/<municipio>[/<tipo>]`.

| Template | Recebe | Cuidados |
| --- | --- | --- |
| `search.liquid` | `page`, `search` | Funciona sem JavaScript: os filtros são um `GET` comum. Trate `search.isEmpty` (mostre `search.suggestions`, se houver, e um caminho de volta) e `null` em `search.filters`. Respeite `page.search.textEnabled` no campo de texto. (1.4) Mostre os filtros ativos com `search.activeFilters`: cada `removeUrl` já mantém os outros filtros, não monte a URL à mão. (1.4, #60) O formulário fica num `<details class="filters-panel">` com o botão "Filtros (N)" (`search.activeFilters.size`). A ordenação (`ordem`) pode ficar fora do `<form>` se usar o atributo `form` do formulário dos filtros. (1.4, #61) `search.total` conta todas as páginas; `search.breadcrumbs` vai no `partials/breadcrumbs` |
| `partials/search-form.liquid` | `page` e, na busca, `search` e `sortOutside` | Sem `search` e sem `home`, mostra só o campo de texto. Com `search`, os filtros de município, tipo, finalidade, preço e ordenação no formulário `filtros-busca`, com os nomes de campo `q`, `municipio`, `tipo`, `finalidade`, `preco_min`, `preco_max`, `quartos_min` (1.9, #86; opções em `search.options.bedrooms`) e `ordem`. Um partial sobrescrito sem o `quartos_min` perde o filtro ao reenviar o formulário. (1.4, #58) Com `sortOutside: true`, a ordenação sai do partial: o `search.liquid` embutido a mostra acima da grade, ligada ao formulário pelo atributo `form="filtros-busca"`, e só passa `sortOutside` quando há resultados (sem a barra, a ordem escolhida se perderia ao mudar um filtro) |
| `partials/breadcrumbs.liquid` | `breadcrumbs` (`search.breadcrumbs` ou `offer.breadcrumbs`) | (1.4, #61) Use o `name` e a `url` prontos; o item com `url` `null` é a página atual e leva `aria-current="page"`. Com um item só, não desenhe a trilha |
| `partials/offer-card.liquid` | `offer` (um `OfferCard`) | O link é `offer.url`; `neighborhood`, `bedrooms`, `builtArea` e `photo` podem ser `null`. (1.4, #61) `photoCount` é o número de fotos; o embutido mostra "N fotos" com mais de uma. (1.4) Sem `photo`, mostre o estado "sem foto" com a mesma proporção da foto, para os cartões terem a mesma altura; `offer.type` escolhe o ícone e `offer.purpose == "rent"` pede o "/mês". Anunciante e data ficam na página da oferta |
| `partials/pagination.liquid` | `pagination` | `prevUrl` e `nextUrl`, já prontos e com os filtros; o cursor é opaco, não monte a URL à mão. (1.4) `label` é o texto do centro (não há número de página) |

`page.nav.connectUrl` é `/conectar` quando a conexão está disponível e `null` quando não está; o rodapé embutido só mostra o link quando ele existe.

Os partials recebem o que o `render` passa: os embutidos usam `{% render "partials/footer", page: page %}`. Mantenha esse padrão ao sobrescrever.

Filtros: `{{ "logo.webp" | asset_url }}` → `/tema/logo.webp?v=…` (vazio se o arquivo não existe); `{{ 123456 | money }}` → `R$ 1.234,56`; `{{ 72 | area }}` → `72,0 m²`; `{{ 3 | pluralize: "quarto", "quartos" }}` → `3 quartos`.

**Faça:**

- trate `null` em todo campo opcional (`{% if offer.location.neighborhood %}`);
- use as URLs prontas do modelo de visão (`offer.contact.whatsappUrl`, `offer.contact.listingUrl`, `card.url`);
- respeite `page.search.textEnabled`: sem ele, não mostre o campo de texto;
- use `{{ page.seo.headHtml | raw }}` dentro do `<head>` do `layout.liquid`;
- use os filtros `money`, `area`, `pluralize` e `asset_url`.

**Não faça:**

- usar `raw` em qualquer campo que não termine em `Html`;
- montar link de WhatsApp ou de contato a partir de dados crus. O contato **sempre** vai ao corretor e nunca à vitrine;
- mostrar a localização com mais precisão do que a que chega no modelo;
- remover o bloco de SEO (`headHtml`): é ele que traz a canônica, o `noindex`, o Open Graph e o JSON-LD ([ADR-004](../../docs/adr/adr-004-urls-canonica-e-indexacao.md)).

---

## 5. O que o tema não pode

- **JavaScript:** o tema não serve `.js`, e a CSP só libera os scripts embutidos da vitrine. Script inline também é bloqueado.
- **Estilo inline** (`style="..."`): bloqueado pela CSP. Use o CSS em `static/`.
- **Código no servidor:** Liquid não executa JavaScript. `include` e `render` só alcançam os diretórios de templates.
- **Painel:** o painel não usa os templates nem o CSS do tema.
- **Arquivos fora da lista:** `static/` aceita só `css`, `png`, `jpg`, `jpeg`, `webp`, `avif`, `ico`, `svg` e `woff2`.

---

## 6. Acessibilidade e qualidade

Tokens e componentes do tema padrão (`assets/base.css`, 1.4):

- **Cores:** as cinco do `theme.json` (`--color-primary`, `--color-primary-contrast`, `--color-accent`, `--color-background`, `--color-text`) e as derivadas por `color-mix(in srgb, …)`: `--color-surface`, `--color-border`, `--color-control-border`, `--color-text-muted`, `--color-primary-soft`, `--color-ok-text`/`--color-ok-bg`, `--color-warning-text`/`--color-warning-bg` e as do rodapé. `/tema.css` sobrescreve só as cinco; as derivadas acompanham.
- **Forma:** `--radius: 0`, `--border` de 1 px, `--shadow: none`, `--focus-ring` de 3 px na cor de destaque.
- **Fonte:** Figtree em `assets/fonts/figtree.woff2` (OFL), servida pela vitrine, com `system-ui` de reserva.
- **Componentes:** `button`/`.button` e `.button-secondary` (44 px), `.badge` (`-primary`, `-ok`, `-warning`), `.chip` (filtro ativo), `.field` (rótulo e campo) e `.card`.

- **Celular (#60):** confira 360 e 390 px; alvos de toque com pelo menos 44 px (`--control-height`); menus, filtros e galeria funcionam sem JavaScript (`<details>`, `scroll-snap`); elementos fixos reservam espaço no fim da página.

**Faça:** use os tokens e os componentes nas telas novas; ao criar ou mudar uma derivada, mude a fórmula também em `src/theme/derived.ts` (o teste compara com o `:root`), acrescente o par de contraste lá e dê a ela um valor sem `color-mix()` no bloco `@supports not (color: color-mix(...))`. Elemento que depende de `:has()` precisa de alternativa sem ele (o foco do cartão e o espaço da barra de contato têm).

**Não faça:** cor fixa em hexadecimal fora do `:root` (ela não acompanha o `theme.json`), sombra ou canto arredondado no tema padrão, fonte de outra origem.

- Contraste WCAG AA. Se as cores do `theme.json` reprovam, o log avisa.
- Foco visível, rótulos em todos os campos, ordem de tabulação lógica.
- Páginas que funcionam sem JavaScript e são legíveis no celular.
- Fotos com `alt`, `width`, `height` e `srcset`, que vêm prontos do modelo de visão, `sizes` conforme o layout e `loading="lazy"`.
- Selo opcional "feita com Imobiliária Aberta" (`madeWithBadge`). A vitrine nunca se apresenta como site oficial do projeto.

---

## 7. Checklist de segurança

Use este checklist em todo PR que toque templates públicos, `assets/`, `src/views/` ou o carregamento do tema, e ao revisar um tema de terceiros.

- [ ] Nenhum `raw` fora de campos `*Html`.
- [ ] Nenhum `<script>`, `on*=""` ou `style=""` nos templates.
- [ ] Os links de contato vêm de `offer.contact` e levam ao corretor.
- [ ] As URLs do `theme.json` são `https:` ou caminhos relativos.
- [ ] O modelo de visão novo ou alterado não expõe payload, config ou dados do painel, e está no catálogo do blueprint.
- [ ] A resposta de `/tema/*` mantém a CSP com `sandbox` e o `nosniff`, e recusa extensões fora da lista.
- [ ] A mudança na API do tema subiu a versão certa (MINOR ou MAJOR) e entrou nas notas da versão.
