# Como criar e manter um tema

Guia para quem opera uma vitrine e quer dar a ela nome, logo, cores e textos próprios **sem mudar o código-fonte**. O tema fica fora da imagem e do repositório, então sobrevive às atualizações da vitrine. As regras normativas estão no [blueprint de tema](../architecture/blueprint/blueprint-tema.yaml) e o porquê, no [ADR-006](adr/adr-006-contrato-do-tema.md). Quem contribui com o tema embutido lê também o [handbook de tema](../architecture/handbook/handbook-tema.md).

## 1. Onde o tema fica

O serviço `web` lê o tema do diretório apontado por `THEME_DIR`. No Compose, é a pasta `./theme`, ao lado do `compose.yaml`, montada somente leitura em `/theme`:

```text
theme/
├── theme.json          # identidade e versão da API do tema (obrigatório)
├── static/             # logo, favicon, CSS, imagens e fontes, servidos em /tema/
└── templates/          # opcional: só os .liquid que você quer sobrescrever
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
  "themeApi": "1.0",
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
    "termsUrl": "https://associacao.example.com/termos"
  },
  "madeWithBadge": true
}
```

| Campo | O que é | Regras |
| --- | --- | --- |
| `themeApi` | Versão da API do tema para a qual o tema foi feito | Obrigatório. Hoje, `"1.0"` |
| `name` | Nome da vitrine, no cabeçalho, no título das páginas e no `alt` do logo | Até 60 caracteres |
| `tagline` | Chamada da vitrine, usada na descrição das páginas | Até 160 |
| `colors` | `primary` (links e botões), `primaryContrast` (texto dos botões), `accent` (indicador de foco), `background` e `text` | `#rrggbb`. Pode informar só algumas |
| `logo` | Arquivo em `static/` | `png`, `webp` ou `svg` |
| `favicon` | Arquivo em `static/` | `ico`, `png` ou `svg`. Sem ele, vale o favicon padrão |
| `stylesheet` | CSS próprio em `static/`, carregado depois do CSS base | `css` |
| `home` | `title` (até 120) e `intro` (até 600) da página inicial | |
| `footer` | `text` (até 300) e até 10 `links` com `label` e `url` | |
| `operator` | Contatos de quem opera a vitrine: `name`, `email`, `whatsapp` (telefone com DDI) e `url` | Aparecem no rodapé |
| `legal` | `privacyUrl` e `termsUrl`: política de privacidade e termos de uso | Sem eles, os links não aparecem. Veja os [modelos](modelos/README.md) |
| `madeWithBadge` | Mostra "Feita com Imobiliária Aberta" no rodapé | Padrão `true` |

Regras gerais:

- Toda URL é `https://` ou um caminho relativo à vitrine (`/sobre`). `http:`, `javascript:`, `data:` e outros esquemas são recusados.
- Um campo inválido **não derruba a vitrine**: ele é ignorado, o padrão vale no lugar dele e o log de inicialização do `web` mostra o aviso. Confira com `docker compose logs web` depois de cada mudança.
- As cores chegam às páginas por `/tema.css`, gerado pela vitrine. O log avisa quando uma combinação reprova o contraste WCAG AA (4,5:1 para texto, links e botões; 3:1 para o foco).
- A vitrine nunca se apresenta como site oficial do projeto Imobiliária Aberta. O selo diz só que ela foi feita com o software e que é independente.

## 3. Ajustar o visual com CSS

Prefira CSS a sobrescrever templates: o CSS continua valendo quando os templates embutidos melhoram.

1. Crie `static/tema.css` e aponte-o em `"stylesheet": "tema.css"`.
2. Use as variáveis do tema: `--color-primary`, `--color-primary-contrast`, `--color-accent`, `--color-background`, `--color-text`, `--font-body`, `--space`, `--radius` e `--max-width`.
3. As classes do tema padrão estão em [`assets/base.css`](../assets/base.css): `site-header`, `site-brand`, `site-logo`, `search-form`, `site-footer`, `footer-links`, `made-with` e outras.

Fontes próprias (`woff2`) e imagens ficam em `static/` e são referenciadas no CSS por caminho relativo (`url("fontes/minha.woff2")`).

## 4. Sobrescrever um template

Quando o CSS não basta (mudar a estrutura de uma página):

1. Copie o template embutido de [`templates/public/`](../templates/public/layout.liquid) para `theme/templates/`, com o **mesmo nome** e a mesma pasta (`partials/footer.liquid`, por exemplo).
2. Edite a cópia. A vitrine procura primeiro em `theme/templates/` e depois nos embutidos, então sobrescreva só o que precisa.
3. Reinicie o `web`.

O que cada template recebe e os filtros disponíveis (`asset_url`, `money`, `area` e `pluralize`) estão no [handbook de tema](../architecture/handbook/handbook-tema.md#4-o-que-o-template-recebe). Para usar um arquivo de `static/` num template, use `{{ "foto.webp" | asset_url }}`.

O tema não pode ter JavaScript, estilo inline (`style="..."`) nem `raw` fora dos campos `*Html`. Os templates do painel do operador nunca são sobrescritos.

## 5. Manter o tema ao atualizar a vitrine

- O tema fica em `./theme`, fora da imagem: trocar a versão da vitrine não apaga nem altera nada nele. Inclua a pasta no seu backup.
- A cada atualização, leia nas notas da versão a lista de **templates embutidos que mudaram** e compare com os que você sobrescreveu.
- Se a vitrine subir o MAJOR da API do tema (de `1.x` para `2.0`), seus templates passam a ser ignorados e os embutidos valem no lugar deles. A identidade (`theme.json`) e os estáticos continuam valendo. O log de inicialização mostra o aviso "tema incompatível". Atualize os templates sobrescritos e o `themeApi`.
- Um MINOR novo (`1.0` → `1.1`) só acrescenta: o tema continua funcionando sem mudança.
