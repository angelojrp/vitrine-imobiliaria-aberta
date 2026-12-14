# ADR-006 — Contrato do tema

- **Status:** Aceito
- **Data:** 2026-12-09
- **Deciders:** angelojrp (dono do produto)
- **Escopo:** transversal
- **Relacionado:** [ADR-001](adr-001-hospedagem-e-stack.md) (itens 2 e 9), [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md), issue [#15](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/15), issue [#9](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/9). O [ADR-012](adr-012-termo-de-adesao-no-painel.md) ajusta o item 2: o termo de adesão publicado no painel vale no lugar do que estiver no tema. A política de privacidade e os termos de uso continuam no tema

---

## Contexto

O ADR-001 (item 2) decide que o tema sobrescreve templates LiquidJS por uma lista de diretórios (`THEME_DIR` antes dos embutidos), traz um arquivo de identidade e arquivos estáticos, e sobrevive às atualizações sem fork. O formato detalhado ficou para a #9.

Dessa decisão saem duas lacunas que afetam outros componentes:

- **O tema depende de uma interface.** Um template sobrescrito usa os nomes dos templates, os campos dos modelos de visão e os filtros Liquid da vitrine. Se um campo mudar de nome numa atualização, o tema quebra em produção. É a mesma situação de uma API pública.
- **O tema roda na mesma origem do painel.** O ADR-001 impede que o tema execute código no servidor. Mas um JavaScript do tema no navegador, ou um SVG com script aberto direto, roda na origem da vitrine. Se o operador estiver logado, esse código lê as páginas do painel com a sessão dele, inclusive o token de CSRF ([ADR-002](adr-002-autenticacao-e-papeis-do-painel.md)).

---

## Decisão

### 1. API do tema e versão

- A **API do tema** é formada pelos **nomes dos templates sobrescrevíveis**, pelos **modelos de visão** que cada um recebe, pelos **filtros e tags Liquid** próprios da vitrine e pelo **formato do `theme.json`**.
- Ela tem **versão própria**, `MAJOR.MINOR`, publicada pela vitrine (`THEME_API_VERSION`) e declarada pelo tema em `theme.json` (`"themeApi": "1.0"`):
  - acrescentar um template, um campo ou um filtro sobe o **MINOR**;
  - remover ou renomear, ou mudar o tipo ou o sentido de um campo, sobe o **MAJOR** da API e exige uma **versão maior da vitrine**.
- Na inicialização, o `web` confere a compatibilidade. O tema é compatível quando tem o mesmo MAJOR da vitrine e um MINOR menor ou igual ao dela. Um tema **incompatível** não derruba a vitrine: os templates dele são ignorados, os templates embutidos são usados, a identidade e os estáticos continuam valendo se forem válidos, e o log de inicialização e o painel mostram o aviso.
- As notas de cada versão listam os templates embutidos que mudaram, para que quem sobrescreveu um deles saiba o que revisar.

### 2. Estrutura do tema

```text
theme/                  # THEME_DIR, montado como volume somente leitura
├── theme.json          # identidade e themeApi
├── templates/          # só os .liquid que o tema sobrescreve
└── static/             # servidos em /tema/
```

- `theme.json` é validado por um schema TypeBox na inicialização. Ele traz o nome da vitrine, a chamada da página inicial, as cores, os textos da página inicial e do rodapé, os contatos do operador, os links para a política de privacidade e os termos e o selo "feita com Imobiliária Aberta". Um campo inválido é ignorado, com aviso, e o padrão do tema embutido vale no lugar dele.
- As **cores** são validadas (`#rrggbb`) e chegam às páginas por uma folha de estilo gerada (`/tema.css`), nunca por estilo inline.

### 3. Limites de segurança do tema

- **Sem código no servidor:** só templates Liquid (ADR-001). O motor é configurado para resolver `include` e `render` só dentro da lista de diretórios, sem caminho absoluto nem `..`.
- **Sem JavaScript do tema.** A pasta `static/` aceita só CSS, imagens raster (`png`, `jpg`, `webp`, `avif`, `ico`), `svg` e fontes (`woff2`). Qualquer outro tipo responde `404`. As páginas públicas têm uma CSP com `script-src 'self'`, que só libera os scripts embutidos da vitrine (`/assets/`), sem script inline.
- **Estáticos isolados:** as respostas de `/tema/*` levam `Content-Security-Policy: sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:` e `X-Content-Type-Options: nosniff`. Um SVG aberto direto não executa script na origem da vitrine.
- **Saída escapada:** o LiquidJS escapa toda saída (`outputEscape: "escape"`, ADR-001). Só os campos que o modelo de visão marca como HTML pronto, gerado e escapado pela vitrine (por exemplo, o bloco de metadados e o JSON-LD), podem usar o filtro `raw`. Nenhum dado do feed chega cru ao template.
- **O painel não usa o tema:** os templates e o CSS do painel são embutidos e não são sobrescritos nem estilizados pelo tema.

### 4. O que o template recebe

- Cada página recebe um **modelo de visão tipado**, montado pela vitrine (ADR-001), com os nomes de campo em inglês. Um tema nunca recebe o payload do feed, a configuração, as variáveis de ambiente nem dados do painel.
- Os contatos chegam como **URLs prontas** (`whatsappUrl`, `listingUrl`), montadas e validadas pela vitrine. O template não monta link de contato a partir de dados crus. Isso garante a regra do README: o contato sempre vai ao corretor.
- O modo da busca textual (`search.textEnabled`) faz parte do modelo de visão, e os templates o respeitam (ADR-001, item 7).
- O catálogo dos templates, dos campos e dos filtros fica no [blueprint de tema](../../architecture/blueprint/blueprint-tema.yaml).

---

## Alternativas consideradas

### A — Templates e modelos de visão sem compromisso de compatibilidade — *rejeitada porque* toda atualização poderia quebrar temas em produção, e o operador deixaria de atualizar.

### B — Versão da API do tema igual à versão da vitrine — *rejeitada porque* uma versão maior da vitrine por motivo de banco ou de configuração invalidaria todos os temas sem necessidade.

### C — Permitir JavaScript do tema no navegador — *rejeitada porque* o script roda na mesma origem do painel e lê as páginas do painel com a sessão do operador. Melhorias progressivas entram como scripts embutidos da vitrine, revisados no projeto.

### D — Painel num domínio ou porta separada — *adiada.* Isolaria o painel de qualquer conteúdo do tema, mas acrescenta um domínio, um certificado e um passo na instalação. Com as regras do item 3, a mesma origem é aceitável. Se o tema precisar de JavaScript próprio, esta alternativa volta num novo ADR.

### E — Recusar iniciar com tema incompatível — *rejeitada porque* uma atualização derrubaria o portal. Voltar para os templates embutidos mantém o site no ar com a identidade do operador.

---

## Consequências

### Positivas

- Quem faz tema sabe o que pode usar e quando uma atualização exige revisão.
- Uma atualização não derruba o portal por causa do tema.
- Um tema de terceiros não executa código no servidor nem no navegador.

### Negativas / trade-offs

- Os modelos de visão viram interface pública: renomear um campo exige versão maior, então os nomes precisam ser escolhidos com cuidado na #9.
- Sem JavaScript do tema, efeitos visuais ficam limitados ao CSS e aos scripts embutidos.
- O tema incompatível volta silenciosamente para o visual padrão, se o operador não olhar o log ou o painel.

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#3](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/3) | Motor LiquidJS com a lista de diretórios, sem caminho absoluto e com `outputEscape`. A CSP das páginas públicas. |
| [#9](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/9) | `theme.json` com schema e `themeApi`, conferência de compatibilidade, `/tema.css`, `/tema/*` isolado e catálogo dos templates e dos modelos de visão, com a versão 1.0 da API. A documentação de como criar um tema. |
| [#11](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/11) | O guia de atualização orienta conferir o aviso de tema incompatível. |

---

## Riscos

- **Campo do modelo de visão exposto por engano.** Os testes de renderização comparam o modelo de visão de cada página com o catálogo do blueprint, e um campo fora do catálogo reprova o teste.
- **SVG ou CSS malicioso** no tema. O isolamento de `/tema/*` e a CSP cobrem script. CSS pode alterar a aparência, mas não lê dados do painel, que não carrega o CSS do tema.
