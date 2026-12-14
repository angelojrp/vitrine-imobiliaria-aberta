# ADR-013 — Cards das ofertas na conversa

- **Status:** Aceito
- **Data:** 2026-12-14
- **Deciders:** angelojrp (dono do produto), que pediu os cards na issue [#91](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/91). As escolhas técnicas e a apresentação de vários resultados foram propostas pelo agente e ficam para confirmação na revisão do PR
- **Escopo:** backend
- **Relacionado:** [ADR-012](adr-012-busca-por-agentes-de-ia.md) (acrescenta métodos ao item 2), [ADR-006](adr-006-contrato-do-tema.md), [ADR-011](adr-011-copia-local-das-fotos.md), [interface MCP no ChatGPT](https://developers.openai.com/plugins/build/chatgpt-ui) e [extensão MCP Apps 2026-01-26](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)

---

## Contexto

A busca por agentes ([ADR-012](adr-012-busca-por-agentes-de-ia.md)) responde com dados, e o assistente os escreve em texto. Alguns assistentes, como o ChatGPT, mostram um componente do próprio servidor junto da resposta, pela extensão **MCP Apps**: um documento HTML, lido como recurso, que roda num iframe isolado e conversa com o assistente por mensagens.

As forças em jogo:

- **Nem todo cliente mostra componentes.** A conversa em texto precisa continuar suficiente.
- **O contrato da busca é fechado.** Os cards não podem acrescentar campo à resposta nem mudar o texto.
- **O conteúdo é de vários anunciantes.** Título e nome são texto de terceiros.
- **Uma busca traz até 50 ofertas,** muitas vezes sem foto, numa tela que pode ser de celular.

---

## Decisão

### 1. Um recurso `ui://`, ligado à ferramenta

- O servidor passa a declarar a capacidade `resources` e a responder `resources/list`, `resources/read` e `resources/templates/list` (lista vazia), nas duas gerações do protocolo.
- Há um recurso, `ui://vitrine/offer-cards-v1.html`, do tipo `text/html;profile=mcp-app`. Os assistentes guardam o componente por esse endereço: uma mudança que quebre pede `v2`.
- No `tools/list`, a `search_offers` ganha `_meta.ui.resourceUri` (e `openai/outputTemplate`, o nome que o ChatGPT também aceita). Nome, descrição, schemas, anotações, `instructions`, `content` e `structuredContent` continuam os do contrato.
- Os cards vêm com a busca ligada (`AGENT_SEARCH_ENABLED`). Não há variável própria.

### 2. Um arquivo HTML, sem dependência e sem build

- `templates/agent/offer-cards.html`, com o estilo e o script dentro. Ele fala com o assistente por `postMessage`, sem o SDK do MCP Apps e sem biblioteca de interface.
- **Não é parte da API do tema.** O componente aparece na interface do assistente e usa as cores e a fonte dele, quando informadas. O tema não o sobrescreve.
- Todo texto de anúncio entra como nó de texto, nunca como HTML.
- A política de conteúdo pedida libera **só** as imagens da própria vitrine (`resourceDomains`), sem `connectDomains` e sem iframes. `_meta.ui.domain` é a origem de `PUBLIC_URL`, exigida para publicar o plugin.

### 3. O que o card mostra

Foto (quando há), finalidade e tipo, preço com a unidade, título, localização autorizada, características e condições informadas, condomínio e IPTU ("não informado" quando é `null`), data da confirmação da disponibilidade (quando há), anunciante com o CRECI (quando há) e o botão **Ver anúncio original**.

- Nada é deduzido: sem foto, não há área de foto; característica ausente não aparece.
- O botão pede ao assistente que abra o endereço (`ui/open-link`). Ele só existe para um endereço `https` na origem do site do anunciante. Se o assistente não abrir, o endereço aparece para copiar.
- Busca parcial mostra a `message` da vitrine. Busca vazia não mostra card; vazia e parcial mostra só a limitação.

### 4. Um resultado, um card; vários, uma grade

- Um card por oferta, em **grade**: uma coluna na tela estreita, mais colunas quando cabem.
- **Quatro** à vista, e um botão **Mostrar mais** revela o resto da resposta.
- Quando há ofertas além da resposta, o componente diz quantas e pede que a pessoa as peça na conversa, ou que refine a busca depois da 50ª.

A escolha foi conferida num navegador, de 320 a 720 px de largura e só pelo teclado. **A conferência no ChatGPT, no computador e no celular, ainda falta** ([roteiro](../../architecture/handbook/handbook-infra.md#11-piloto-da-busca-por-agentes)). Se ela pedir outra apresentação, a mudança vira um ADR novo.

---

## Alternativas consideradas

### A — Carrossel horizontal — *rejeitada porque* o carrossel que o ChatGPT recomenda pede foto em cada item e de 3 a 8 itens, a oferta pode não ter foto, a resposta pode ter até 50, e a rolagem horizontal é pior pelo teclado e no celular.

### B — Tela cheia — *rejeitada porque* pede mais um toque para ver preço e anunciante, e não há mapa nem edição que a justifiquem.

### C — Todas as ofertas de uma vez — *rejeitada porque* dez cards empilhados no celular empurram a resposta do assistente para longe.

### D — Uma segunda ferramenta só para desenhar, como a documentação do ChatGPT sugere — *rejeitada porque* o contrato da busca tem uma ferramenta, e a segunda receberia as ofertas de volta do modelo, que poderia alterá-las.

### E — SDK do MCP Apps e biblioteca de interface — *rejeitada porque* pediria build e dependências novas para cinco mensagens e uma lista de cards.

---

## Consequências

### Positivas

- Preço, unidade, anunciante e link aparecem como a vitrine os manda, sem depender de como o modelo os escreve.
- Quem não mostra componentes não nota diferença.

### Negativas / trade-offs

- O projeto acompanha por conta própria as mudanças do MCP Apps.
- Ao mostrar um card com foto, o aparelho da pessoa, ou o serviço do assistente, busca a imagem na vitrine, que passa a ver esse pedido como o de qualquer visitante. O [modelo de política](../modelos/politica-de-privacidade.md) diz isso.
- O modelo pode repetir em texto o que os cards já mostram.

---

## Plano de execução

A issue [#91](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/91). Quem já publicou o plugin ([#92](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/92)) atualiza a vitrine, e o diretório lê a ferramenta de novo.

---

## Riscos

- **O assistente não mostra o componente, ou o mostra de outro jeito.** A conversa em texto continua. A conferência no ChatGPT cobre o caso principal; outros assistentes não foram testados.
- **`_meta.ui.domain` tem formato próprio em cada assistente.** O valor segue a documentação do ChatGPT. Um assistente que o recuse fica só com o texto.
