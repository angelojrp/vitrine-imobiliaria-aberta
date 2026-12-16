# Como criar e manter um tema

Guia para quem opera uma vitrine e quer dar a ela nome, logo, cores e textos próprios **sem mudar o código-fonte**. O tema fica fora da imagem e do repositório, então sobrevive às atualizações da vitrine. As regras normativas estão no [blueprint de tema](../architecture/blueprint/blueprint-tema.yaml) e o porquê, no [ADR-006](adr/adr-006-contrato-do-tema.md). Quem contribui com o tema embutido lê também o [handbook de tema](../architecture/handbook/handbook-tema.md).

## 1. Onde o tema fica

O serviço `web` lê o tema do diretório apontado por `THEME_DIR`. No Compose, é a pasta `./theme`, ao lado do `compose.yaml`, montada somente leitura em `/theme`:

```text
theme/
├── theme.json          # identidade e versão da API do tema (obrigatório)
├── static/             # logo, favicon, CSS, imagens e fontes, servidos em /tema/
└── templates/          # opcional: só os .liquid que você quer sobrescrever
    └── legal/          # opcional: política de privacidade e termo de adesão (seção 5)
```

Sem `theme.json`, a vitrine usa o tema padrão e ignora `templates/`.

Há um tema completo de exemplo em [`docs/exemplos/tema/`](exemplos/tema/theme.json). Para começar, copie-o:

```sh
cp -r docs/exemplos/tema/. theme/
docker compose restart web
```

## 2. O `theme.json`

```json
{
  "themeApi": "1.4",
  "name": "Imóveis do Vale Fictício",
  "tagline": "Ofertas das imobiliárias do Vale Fictício num só lugar",
  "colors": {
    "primary": "#0f5132",
    "primaryContrast": "#ffffff",
    "accent": "#9a3412",
    "background": "#fbfaf7",
    "text": "#1c1917"
  },
  "logo": "logo.svg",
  "favicon": "favicon.png",
  "stylesheet": "tema.css",
  "home": { "title": "Encontre seu imóvel", "intro": "Casas e apartamentos da região." },
  "footer": {
    "text": "Vitrine mantida pela Associação Fictícia.",
    "links": [{ "label": "Como anunciar", "url": "https://associacao.example.com/anunciar" }]
  },
  "operator": {
    "name": "Associação Fictícia",
    "email": "contato@vitrine.example.com",
    "whatsapp": "+55 11 90000-0000",
    "url": "https://associacao.example.com"
  },
  "legal": {
    "privacyUrl": "https://associacao.example.com/privacidade",
    "termsUrl": "https://associacao.example.com/termos",
    "adhesionTermsVersion": "2026-12-10"
  },
  "madeWithBadge": true
}
```

| Campo | O que é | Regras |
| --- | --- | --- |
| `themeApi` | Versão da API do tema para a qual o tema foi feito | Obrigatório. Hoje, `"1.9"` (um tema `"1.0"` a `"1.8"` continua valendo) |
| `name` | Nome da vitrine, no cabeçalho, no título das páginas e no `alt` do logo | Até 60 caracteres |
| `tagline` | Chamada da vitrine, usada na descrição das páginas e na faixa do topo do tema padrão | Até 160 |
| `colors` | `primary` (links e botões), `primaryContrast` (texto dos botões), `accent` (indicador de foco), `background` e `text` | `#rrggbb`. Pode informar só algumas |
| `logo` | Arquivo em `static/` | `png`, `webp` ou `svg` |
| `favicon` | Arquivo em `static/` | `ico`, `png` ou `svg`. Sem ele, vale o favicon padrão |
| `stylesheet` | CSS próprio em `static/`, carregado depois do CSS base | `css` |
| `home` | `title` (até 120) e `intro` (até 600) da página inicial; `recentLimit` (1.4): quantas ofertas recentes o início mostra, de 0 a 24 (padrão 6; 0 desliga a seção) | |
| `footer` | `text` (até 300) e até 10 `links` com `label` e `url` | |
| `operator` | Contatos de quem opera a vitrine: `name`, `email`, `whatsapp` (telefone com DDI) e `url` | Aparecem no rodapé |
| `legal` | `privacyUrl` e `termsUrl`: política de privacidade e termos de uso. `adhesionTermsUrl` e `adhesionTermsVersion`: termo de adesão que o corretor aceita em `/conectar` e a versão dele, enquanto nenhum termo for publicado no painel | Sem eles, os links não aparecem, e sem política, termo e versão a conexão de sites fica indisponível ([seção 5](#5-política-de-privacidade-termo-de-adesão-e-conexão-dos-sites)). Veja os [modelos](modelos/README.md) |
| `madeWithBadge` | Mostra "Feita com Imobiliária Aberta" no rodapé | Padrão `true` |

Regras gerais:

- Toda URL é `https://` ou um caminho relativo à vitrine (`/sobre`). `http:`, `javascript:`, `data:` e outros esquemas são recusados.
- Um campo inválido **não derruba a vitrine**: ele é ignorado, o padrão vale no lugar dele e o log de inicialização do `web` mostra o aviso. Confira com `docker compose logs web` depois de cada mudança.
- As cores chegam às páginas por `/tema.css`, gerado pela vitrine. O log avisa quando uma combinação reprova o contraste WCAG AA (4,5:1 para texto, links e botões; 3:1 para o foco).
- A vitrine nunca se apresenta como site oficial do projeto Imobiliária Aberta. O selo diz só que ela foi feita com o software e que é independente.

### Paletas prontas

Cinco paletas para copiar no bloco `colors` do `theme.json`. Todas passam no WCAG AA com as folgas da tabela: texto sobre fundo, link (`primary`) sobre fundo e texto do botão sobre `primary` pedem 4,5:1; o foco (`accent`) sobre o fundo pede 3:1. As derivadas (`--color-surface`, `--color-border` e outras) acompanham sozinhas.

| Paleta | `primary` | `primaryContrast` | `accent` | `background` | `text` | Texto | Link | Botão | Foco |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Verde Vale | `#0f5132` | `#ffffff` | `#9a3412` | `#fbfaf7` | `#1c1917` | 16,75:1 | 8,97:1 | 9,36:1 | 7,00:1 |
| Azul Porto | `#1d4e89` | `#ffffff` | `#b45309` | `#f6f8fb` | `#16202e` | 15,42:1 | 7,89:1 | 8,39:1 | 4,72:1 |
| Terracota | `#9a3412` | `#ffffff` | `#0f5f5a` | `#fbf7f2` | `#2a1f1a` | 15,04:1 | 6,85:1 | 7,31:1 | 7,02:1 |
| Grafite | `#2b3440` | `#ffffff` | `#a15c07` | `#f5f5f4` | `#1c1917` | 16,03:1 | 11,54:1 | 12,59:1 | 4,75:1 |
| Vinho | `#7f1d3a` | `#ffffff` | `#1f6f5c` | `#fbf8f8` | `#241a1d` | 16,03:1 | 9,29:1 | 9,82:1 | 5,70:1 |

Exemplo (Azul Porto):

```json
"colors": {
  "primary": "#1d4e89",
  "primaryContrast": "#ffffff",
  "accent": "#b45309",
  "background": "#f6f8fb",
  "text": "#16202e"
}
```

Para montar a sua, mantenha esses contrastes: o log de inicialização do `web` avisa quando uma combinação reprova, inclusive as cores derivadas do tema padrão (texto secundário, rodapé, selos), que podem reprovar mesmo com as cinco cores aprovadas. Reinicie o `web` depois de trocar as cores.

## 3. Ajustar o visual com CSS

Prefira CSS a sobrescrever templates: o CSS continua valendo quando os templates embutidos melhoram.

1. Crie `static/tema.css` e aponte-o em `"stylesheet": "tema.css"`.
2. Use as variáveis do tema: as cinco cores (`--color-primary`, `--color-primary-contrast`, `--color-accent`, `--color-background`, `--color-text`), as derivadas delas (`--color-surface`, `--color-border`, `--color-text-muted`, `--color-primary-soft` e outras), `--font-body`, `--space`, `--radius`, `--border`, `--focus-ring` e `--max-width`. As derivadas são calculadas a partir das cinco cores: trocar as cores no `theme.json` troca a paleta inteira.
3. As classes do tema padrão estão em [`assets/base.css`](../assets/base.css): `site-header`, `site-strip`, `site-bar`, `site-nav`, `site-brand`, `site-logo`, `search-form`, `site-footer`, `footer-links`, `made-with`, os componentes `button`, `button-secondary`, `badge`, `chip`, `field` e `card`, e outras.

O tema padrão usa a fonte Figtree, servida pela própria vitrine. Para trocar, declare a sua fonte no CSS do tema e mude `--font-body`.

A página inicial do tema padrão mostra uma imagem ao lado do formulário de busca quando existe `static/inicio.webp` (ou `static/inicio.jpg`). A imagem é decorativa e recortada em 4:3; sem ela, o destaque fica em uma coluna.

Fontes próprias (`woff2`) e imagens ficam em `static/` e são referenciadas no CSS por caminho relativo (`url("fontes/minha.woff2")`).

## 4. Sobrescrever um template

Quando o CSS não basta (mudar a estrutura de uma página):

1. Copie o template embutido de [`templates/public/`](../templates/public/layout.liquid) para `theme/templates/`, com o **mesmo nome** e a mesma pasta (`partials/footer.liquid`, por exemplo).
2. Edite a cópia. A vitrine procura primeiro em `theme/templates/` e depois nos embutidos, então sobrescreva só o que precisa.
3. Reinicie o `web`.

O que cada template recebe e os filtros disponíveis (`asset_url`, `money`, `area` e `pluralize`) estão no [handbook de tema](../architecture/handbook/handbook-tema.md#4-o-que-o-template-recebe). Para usar um arquivo de `static/` num template, use `{{ "foto.webp" | asset_url }}`.

O tema não pode ter JavaScript, estilo inline (`style="..."`) nem `raw` fora dos campos `*Html`. Os templates do painel do operador nunca são sobrescritos.

## 5. Política de privacidade, termo de adesão e conexão dos sites

Os corretores conectam os sites à vitrine em `/conectar`, pelo protocolo de marketplace da Imobiliária Aberta ([ADR-008](adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)). Para isso a vitrine precisa de uma política de privacidade, que fica no tema, e de um termo de adesão com versão.

**O caminho mais simples para o termo é o painel.** Em **Termo de adesão** (`/painel/termo`), o admin edita um rascunho, que parte do [modelo](modelos/termo-de-adesao.md), confere a prévia e publica. A versão sobe sozinha e vale na hora, sem mexer em arquivo nem reiniciar o `web` ([ADR-012](adr/adr-012-termo-de-adesao-no-painel.md)). A partir da primeira publicação, o termo do painel vale no lugar do que estiver no tema. O modelo precisa ser revisado por um profissional habilitado, e o painel não publica enquanto houver campo entre colchetes.

No tema, os dois textos ficam assim:

| O quê | Onde | Para quê |
| --- | --- | --- |
| Política de privacidade | `legal.privacyUrl` ou `templates/legal/privacy.liquid` | Vai no documento que a instalação do corretor mostra na tela de consentimento (`policy_uri`) |
| Termo de adesão | `legal.adhesionTermsUrl` ou `templates/legal/adhesion-terms.liquid` | O corretor o aceita em `/conectar` antes de autorizar |
| Versão do termo | `legal.adhesionTermsVersion` (até 40 caracteres: letras, números, ponto, `_` e `-`, por exemplo `2026-12-10`) | Fica gravada com o aceite de cada site |

Sem a política, ou sem um termo com versão no painel ou no tema, `/conectar` diz que a conexão está indisponível e o log do `web` lista o que falta.

**Publicar os textos na própria vitrine.** Crie o template com o texto, a partir dos [modelos](modelos/README.md), revisado por um profissional habilitado:

- `templates/legal/privacy.liquid`, servido em `/privacidade`;
- `templates/legal/adhesion-terms.liquid`, servido em `/termo-de-adesao`.

Os dois recebem `page` e usam o layout, como as outras páginas (veja o [exemplo](exemplos/tema/templates/legal/adhesion-terms.liquid)). Sem URL no `theme.json`, a página do tema vale como a URL. A vitrine não tem texto legal embutido: sem o template, a rota responde 404.

**Ou publicar num endereço próprio.** Informe `privacyUrl` e `adhesionTermsUrl` com o endereço `https`.

**Mudou o termo?** Se ele está no painel, publique o texto novo. Se está no tema, suba `adhesionTermsVersion`. O formulário de `/conectar` passa a pedir o aceite da versão nova, e cada conexão guarda a versão que o corretor aceitou.

Os templates das páginas de conexão (`connect.liquid`, `connect-redirect.liquid` e `connect-result.liquid`) podem ser sobrescritos como os outros. O que eles recebem está no [handbook de tema](../architecture/handbook/handbook-tema.md#4-o-que-o-template-recebe).

## 6. Manter o tema ao atualizar a vitrine

- O tema fica em `./theme`, fora da imagem: trocar a versão da vitrine não apaga nem altera nada nele. Inclua a pasta no seu backup.
- A cada atualização, leia nas notas da versão a lista de **templates embutidos que mudaram** e compare com os que você sobrescreveu.
- Se a vitrine subir o MAJOR da API do tema (de `1.x` para `2.0`), seus templates passam a ser ignorados e os embutidos valem no lugar deles. A identidade (`theme.json`) e os estáticos continuam valendo. O log de inicialização mostra o aviso "tema incompatível". Atualize os templates sobrescritos e o `themeApi`.
- Um MINOR novo (`1.0` → `1.1`) só acrescenta: o tema continua funcionando sem mudança. A 1.1 acrescentou as páginas de conexão e as páginas legais; o rodapé embutido (`partials/footer.liquid`) ganhou os links de `/conectar` e do termo de adesão. A 1.2 acrescentou a página da oferta (`offer.liquid`, `gone.liquid` e os partials `gallery` e `contact`) e mudou `assets/base.css` (galeria, página da oferta e botão secundário). A 1.3 acrescentou a busca (`search.liquid` e os partials `offer-card` e `pagination`); o `partials/search-form.liquid` embutido passou a mostrar os filtros na página de busca, a página inicial passou a listar os municípios com oferta e o `assets/base.css` ganhou os estilos de filtros, lista de ofertas e paginação. A 1.4 deu ao tema padrão a identidade visual do Imobiliária Aberta: cores padrão novas, fonte Figtree, cantos retos, faixa no topo com o `tagline`, rodapé escuro com os links agrupados e o formulário de busca no destaque do início. Mudaram `home.liquid`, `partials/header.liquid`, `partials/footer.liquid`, `partials/search-form.liquid` e `assets/base.css`; `home.cities` ganhou `code`. Na busca (#58), os filtros ficam num cartão, os filtros ativos viram chips que removem um filtro cada (`search.activeFilters`), a ordenação sobe para acima da grade (o `search.liquid` embutido passa `sortOutside: true` ao `partials/search-form`; se você sobrescreveu só o `search-form`, tire dele a ordenação quando receber `sortOutside` e dê ao formulário o `id="filtros-busca"`), o cartão de oferta ganhou a foto 4:3, o selo da finalidade, o preço em destaque e o estado "sem foto" com ícone do tipo (`OfferCard.type` e `OfferCard.purpose`), e a paginação mostra `pagination.label` entre os botões; o cartão não mostra mais o anunciante nem a data de atualização (os campos continuam no modelo). Mudaram também `search.liquid`, `partials/offer-card.liquid` e `partials/pagination.liquid`. Na página da oferta (#59), a galeria virou um mosaico com o botão "Ver N fotos", as características principais ficam numa faixa com ícones, os custos aparecem na tabela "Quanto custa por mês" (o modelo `offer` ganhou `purpose`, `condoFeeCents`, `iptuMonthlyCents` e `iptuPeriod`), a localização ganhou a frase da precisão informada e o cartão de contato ficou fixo na rolagem, com o selo "Disponível". Mudaram `offer.liquid`, `gone.liquid`, `partials/gallery.liquid` e `partials/contact.liquid`. Ainda na 1.4 (#61), o início passou a receber as ofertas recentes (`home.recentOffers`, até `home.recentLimit`), o destaque com foto (`home.featured`, mostrado quando o tema não tem `static/inicio.webp` nem `static/inicio.jpg`) e os tipos de imóvel com a contagem (`home.types`); a busca ganhou o total (`search.total`) e a trilha (`search.breadcrumbs`), a oferta ganhou a trilha (`offer.breadcrumbs`) e o cartão ganhou `photoCount` (o selo "N fotos"). O partial novo `partials/breadcrumbs.liquid` desenha a trilha; mudaram `home.liquid`, `search.liquid`, `offer.liquid` e `partials/offer-card.liquid`. Nos ajustes do celular (#60), o menu e os filtros da busca viraram `<details>`, a galeria ganhou uma faixa de rolagem horizontal e a página da oferta ganhou a barra fixa de contato; mudaram `partials/header.liquid`, `search.liquid`, `partials/gallery.liquid`, `partials/contact.liquid` e `assets/base.css`, sem campo novo nos modelos. Se você sobrescreveu algum deles, compare com o embutido. A 1.5 passou a servir as fotos da própria vitrine: cada foto ganhou `variants` e `srcset`, e `url`, `width` e `height` continuam valendo. Mudaram `home.liquid`, `partials/offer-card.liquid` e `partials/gallery.liquid`, que agora usam `srcset` e `sizes`, e o texto do `connect.liquid`, que pede a Imobiliária Aberta 0.11.0. A 1.6 não tem campo novo: os links de contato da oferta abrem numa nova aba (`target="_blank" rel="noopener"`, sem `noreferrer`) e avisam isso aos leitores de tela; mudou `partials/contact.liquid`. A 1.7 também não tem campo novo: a lista de fotos da oferta recebe o foco do teclado, para a faixa do celular rolar com as setas; mudaram `partials/gallery.liquid` e `assets/base.css`. Se você sobrescreveu esse partial, repita na lista `role="list"` e, com mais de uma foto, `tabindex="0"` e `aria-label="Todas as fotos"`. A 1.8 acrescentou `adhesion-terms.liquid`, a página do termo de adesão publicado no painel (`terms.version`, `terms.publishedAtLabel` e `terms.contentHtml`); nenhum template embutido mudou. **Atenção:** a página não carrega mais imagem de outro endereço; se o seu tema usa uma imagem externa num template ou no CSS, ponha o arquivo em `static/`. A 1.9 acrescentou à busca o filtro de mínimo de quartos (`search.filters.bedroomsMin` e `search.options.bedrooms`, campo `quartos_min`); mudou `partials/search-form.liquid`. Se você sobrescreveu esse partial, inclua o campo, ou o filtro se perde ao reenviar o formulário. Ela também passou a avisar, em `/conectar`, que as ofertas liberadas podem aparecer em agentes de IA, quando a busca por agentes está ligada (`connect.agentSearch`); mudou `connect.liquid`. Se você sobrescreveu esse template e liga a busca, repita o aviso.
