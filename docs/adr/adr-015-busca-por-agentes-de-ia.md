# ADR-015 — Busca de ofertas por agentes de IA

- **Status:** Aceito
- **Data:** 2026-12-13
- **Deciders:** angelojrp (dono do produto), no épico [#84](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/84): o padrão vem da Imobiliária Aberta, cada operador publica o próprio plugin e pode deixar a busca desligada, e a vitrine responde com as ofertas já lidas. As escolhas técnicas (variáveis, endereço, versões do protocolo, servidor sem SDK, acesso público, regra da cobertura, limites e registro) foram propostas pelo agente na issue [#85](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/85) e ficam para confirmação na revisão do PR
- **Escopo:** transversal
- **Relacionado:** [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md), [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) (documento do cliente), [ADR-009](adr-009-leitura-pelo-feed-v2.md) (leituras e aviso de mudança), [ADR-010](adr-010-sites-locais-por-http.md), [ADR-011](adr-011-copia-local-das-fotos.md), issues [#86](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/86) a [#92](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/92), [#133](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/133) e [#134](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/134). Da Imobiliária Aberta v0.12.0: [contrato da busca](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.12.0/docs/api/marketplace/agent-search/README.md), [ADR-026](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.12.0/docs/adr/adr-026-ofertas-a-agentes-por-marketplaces.md), [capacidade `agents.search`](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.12.0/docs/api/marketplace/README.md#busca-por-agentes-de-ia) e [marca no feed](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.12.0/docs/api/README.md#marca-para-agentes-de-ia). O [ADR-017](adr-017-adaptadores-de-outros-formatos.md) ajusta o item 4: as ofertas de um adaptador não vão a agentes

---

## Contexto

Uma pessoa pode pedir imóveis a um agente de IA, como o ChatGPT. A vitrine já reúne as ofertas de vários sites e pode responder a essa busca.

A Imobiliária Aberta publicou o padrão na v0.12.0: a capacidade `agents.search`, a marca `shareWithAgents` em cada oferta do feed e o **contrato da busca**, com a ferramenta `search_offers`, os schemas, os estados da resposta, as regras de exibição e as proteções mínimas. **Este ADR não repete o contrato.** Ele decide o que o contrato deixa para cada marketplace e como as regras dele se encaixam na vitrine.

As forças em jogo:

- **O endereço é público e o cliente é desconhecido.** O mesmo endereço que atende o ChatGPT atende qualquer programa.
- **O corretor escolhe o que vai a agentes.** Errar essa regra expõe uma oferta que ele escondeu.
- **A pergunta vem de uma conversa.** O texto da localidade é escrito por um modelo a partir do que a pessoa disse, e pode trazer dado pessoal.
- **A vitrine é pequena.** Roda numa VPS modesta, com um processo web, e tem poucas dependências por escolha.

---

## Decisão

### 1. Desligada por padrão, numa variável

- **`AGENT_SEARCH_ENABLED`**, `true` ou `false`, com padrão **`false`**.
- **Desligada:** o documento do cliente não muda, `/mcp` responde `404` (a rota nem é registrada) e nenhuma tela fala de agentes.
- **Ligada:** o documento do cliente passa a declarar `agents.search`, e `/mcp` responde. As duas coisas andam juntas, porque declarar a capacidade obriga a cumprir o contrato inteiro.
- A busca só existe com a conexão de sites disponível, isto é, com a política de privacidade no tema e o termo publicado no painel ou no tema ([ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) e [ADR-012](adr-012-termo-de-adesao-no-painel.md)). Sem eles não há documento do cliente: `/mcp` continua em `404`, e um aviso na inicialização diz o que falta. Publicar o termo no painel abre a conexão e a busca na hora, sem reiniciar.
- A marca do feed é gravada em toda leitura, com a busca ligada ou não.

**Ligar não basta para as ofertas aparecerem.** A instalação só manda a marca à conexão autorizada **depois** que a vitrine declarou a capacidade. Cada corretor já conectado precisa autorizar de novo, e o site dele precisa da Imobiliária Aberta v0.12.0 ou superior. Quem não fizer isso continua na vitrine, fora da busca por agentes. A versão mínima para conectar não muda (v0.11.0).

### 2. Servidor MCP em `POST /mcp`, sem sessão e sem SDK

- **Endereço:** `PUBLIC_URL` + `/mcp`, no processo `web`. É um contrato técnico, e não uma página, por isso não segue a regra dos caminhos em português ([ADR-004](adr-004-urls-canonica-e-indexacao.md)).
- **Transporte:** Streamable HTTP, sem sessão. Toda resposta é um JSON só, sem SSE. `GET` e `DELETE` respondem `405`.
- **Versões do protocolo:** a `2026-07-28`, que dispensa o `initialize`, e as anteriores `2025-11-25` e `2025-06-18`, que começam por ele. A documentação do ChatGPT pede Streamable HTTP e não diz qual versão ele usa, então o servidor atende as duas gerações no mesmo endereço.
- **Métodos:** `server/discover`, `initialize`, `ping`, `tools/list` e `tools/call`, além das notificações, respondidas com `202`. Uma ferramenta: `search_offers`.
- **Código próprio, em `src/agents/`,** com a validação em TypeBox que o projeto já usa. Nada é copiado da Imobiliária Aberta além dos arquivos publicados do contrato, que entram como fixtures dos testes.
- **Definição da ferramenta:** nome, descrição, schemas, anotações e `instructions` saem de `tool-v1.json`, com todos os filtros, inclusive os opcionais. O nome do servidor é o da vitrine, e a versão é a do contrato, nunca a da instalação.
- **Cabeçalhos:** um pedido com `Origin` diferente de `PUBLIC_URL` recebe `403`, como o MCP exige. Não há CORS. Toda resposta leva `Cache-Control: no-store`.

### 3. Acesso público, também no piloto

**A busca não pede login nem chave.** Ela só lê, entrega o que os corretores liberaram e a mesma vitrine mostra a qualquer visitante, e não há dado de usuário a proteger.

Uma chave fixa também não funcionaria. Conferido na documentação vigente do ChatGPT em 2026-12-13:

| Regra | Efeito aqui |
| --- | --- |
| O ChatGPT [não apresenta chave de API](https://developers.openai.com/plugins/build/auth) ao servidor. As opções são sem autenticação ou OAuth 2.0 | Não há como proteger o piloto com uma chave |
| A publicação [não aceita chave, token fixo nem cabeçalho próprio](https://developers.openai.com/plugins/deploy/submission), e aceita servidor sem autenticação | O acesso do piloto é o mesmo da publicação |
| O endereço de produção precisa ser [HTTPS público, com Streamable HTTP](https://developers.openai.com/plugins/build/mcp-server) | É o que a vitrine já tem |
| O domínio é verificado por um texto em [`/.well-known/openai-apps-challenge`](https://developers.openai.com/plugins/deploy/submission) | Entra por configuração na [#92](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/92) |
| As [diretrizes](https://developers.openai.com/plugins/plugin-guidelines) pedem política de privacidade, publicador verificado, o mínimo de dados e nenhum rastreamento | Item 7. O resto é do operador, no guia da #92 |
| As faixas de IP de saída são [publicadas](https://developers.openai.com/api/docs/guides/ip-addresses) | O operador pode filtrar no proxy, se quiser |

**O piloto** ([#89](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/89)) se protege assim:

- roda numa instalação separada, só com dados fictícios;
- a busca fica ligada só durante os testes, e desligar é trocar a variável e reiniciar;
- os limites do item 6 valem desde o primeiro dia;
- nenhuma página da vitrine aponta para o endereço;
- quem quiser mais restringe `/mcp` no proxy às faixas publicadas. É opcional e fica fora do código: as faixas mudam, e elas identificam a rede, não a pessoa.

### 4. As ofertas saem do banco, por uma regra única

**A busca só consulta o banco.** Nenhum site é chamado para responder a uma pergunta. Não há cache nem índice próprio: a oferta que o corretor esconde sai da busca assim que a vitrine lê a mudança.

A oferta vai a um agente quando valem **todas** estas condições, numa só função em `src/offers/`, ao lado da regra das páginas e construída sobre ela:

1. a regra de visibilidade das páginas públicas (`visibleOfferCondition`), inteira, inclusive a publicação por município ([ADR-013](adr-013-publicacao-por-municipio.md));
2. a marca `shareWithAgents` é `true` na última leitura da oferta. Ausente vale como `false`;
3. a oferta foi lida há no máximo 24 horas, numa página ou numa busca por ids. É o `confirmed_at`, e é ele que sai em `readAt`;
4. o site é `https`, e o endereço do anúncio está **na mesma origem** dele.

A condição 4 é mais estreita que a das páginas. A vitrine aceita no feed o endereço com ou sem `www.`, mas o contrato manda não entregar a oferta fora da origem do site. Ela também deixa de fora os sites locais por `http` ([ADR-010](adr-010-sites-locais-por-http.md)), que o schema da resposta não aceita. Por estar na regra, e não na montagem da resposta, `total` conta só o que pode sair.

A marca vira uma coluna de `offers`, com padrão `false`. A migração não precisa preencher nada: a marca só chega depois de uma autorização nova, e a chegada dela muda o conteúdo da oferta, que é regravada.

**Na montagem da resposta:**

- cada campo é escrito um a um, a partir do `payload`, sem repassar o objeto do feed;
- `site` é a origem conferida na conexão (`base_url`), nunca um endereço vindo da oferta;
- `photo` é a cópia da própria vitrine ([ADR-011](adr-011-copia-local-das-fotos.md)), na versão de 800 px ou na maior que houver abaixo dela. Assim, quem vê a foto na conversa não manda o IP ao site do corretor;
- a ordem é da publicação mais recente para a mais antiga, com o id como desempate;
- `limit` e `offset` seguem o contrato. É a única consulta pública com `OFFSET`, porque ela para na 50ª oferta.

**Localidade.** O filtro compara com o município, o bairro e a referência **do feed**, sem acento e sem maiúscula, e não com o título. Ele não depende de `SEARCH_TEXT_ENABLED`. Quando a localidade é o nome exato de municípios em mais de uma UF, todos com ofertas que podem ir a agentes, e o pedido não traz `state`, a resposta é `needs_refinement` com as UFs possíveis.

### 5. Cobertura: só conta o site que autorizou agentes

A vitrine guarda, por conexão, se a última leitura com ofertas trouxe a marca: **sim**, **não** ou **ainda não se sabe** (nenhuma oferta lida desde a última autorização). As ofertas que saem são sempre as que passam no item 4; a tabela diz o que muda em `coverage`, só para as conexões `approved`:

| Conexão aprovada | Leitura completa nas últimas 24 h | Sem leitura completa há mais de 24 h, ou nunca |
| --- | --- | --- |
| Autorizou | Não muda | `partial` |
| Ainda não se sabe | Não muda (o site não tem ofertas) | `partial` |
| Não autorizou | Não muda | Não muda |

- O prazo é de 24 horas ou `SITE_STALE_AFTER`, o que for menor: passado ele, as ofertas do site já saem das páginas e da busca.
- **Autorizar de novo zera a situação e as marcas do site.** As ofertas só voltam a agentes depois da leitura com a chave nova, porque a marca anterior valia para outro consentimento. Até lá, a leitura antiga não conta, e a cobertura é `partial`. As páginas não mudam.
- Conexão em análise, suspensa, recusada ou encerrada não entra na busca nem na cobertura, porque também não está nas páginas.
- Oferta escondida por disponibilidade vencida, foto pendente ou município não liberado não torna a resposta parcial. É a regra das páginas, não falta de leitura.
- **Banco fora do ar, ou busca que passa de 5 segundos,** responde `unavailable`. Nunca `empty`.
- A `message` é um texto fixo da vitrine. Não diz qual site falta, nem o motivo, nem que existem ofertas escondidas.
- Um site que falha por semanas mantém a resposta parcial. O painel já mostra o problema, e o operador suspende ou encerra a conexão.

A leitura completa que o contrato exige a cada 24 horas já está garantida: `FEED_READ_INTERVAL` vai de 1 minuto a 6 horas ([ADR-009](adr-009-leitura-pelo-feed-v2.md)). Nenhuma conferência nova é necessária.

### 6. Limites

| Limite | Valor | Conta |
| --- | --- | --- |
| Por IP | 120 pedidos por minuto | Todo pedido a `/mcp` |
| Total | `AGENT_SEARCH_HOURLY_LIMIT`, padrão **1.200 por hora**, de 60 a 100.000 | Cada `tools/call`, de todos os IPs somados |
| Corpo do pedido | 16 KiB | Acima, `413` |
| Ofertas por busca | 50, somando as páginas | Regra do contrato |

- Acima dos dois primeiros, a resposta é `429` com `Retry-After` e um erro JSON-RPC, nunca uma busca vazia. O pedido recusado pelo limite do IP não gasta o total.
- Os contadores ficam na memória do processo, como os limites que a vitrine já tem. Zeram ao reiniciar.
- **O limite por IP é folgado de propósito:** muitas pessoas chegam pelos mesmos endereços do assistente. Atrás de um proxy, ele depende de `TRUST_PROXY`.
- Só o total é configurável, porque depende do tamanho da vitrine. O filtro obrigatório, o teto de 50 e a falta de filtro por anunciante são do contrato e não têm variável.

### 7. Registro: nada da pergunta

- **Nenhuma consulta vai para o banco.**
- **No log da aplicação** fica, por pedido, o que toda rota pública já registra (método, rota, status HTTP e duração), mais o método do MCP, o `status` e a `coverage` da resposta e a quantidade de ofertas devolvidas. É o bastante para saber se a busca é usada e se está falhando.
- **Nunca são registrados:** os filtros, o corpo, o IP, o agente do navegador e o campo `_meta`. Isso vale também para o nível `debug`.
- **O `_meta` é ignorado,** menos os campos do próprio protocolo. O ChatGPT pode mandar nele um identificador anônimo da pessoa, o da conversa e a localização aproximada. A vitrine não os lê, nem para limitar pedidos: qualquer cliente pode inventar o valor.
- Um proxy do operador pode registrar o IP de quem chama, que é o do serviço do assistente. Vale a rotação já recomendada ([ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md)).

**Na política de privacidade,** quem liga a busca precisa dizer, porque o contrato exige o primeiro ponto da `policy_uri`:

- que as ofertas liberadas pelo corretor, com o nome e o CRECI do anunciante, são entregues a agentes de IA, que podem estar fora do Brasil;
- que a vitrine recebe só os filtros da busca, não a conversa, e não os guarda;
- que a conversa é tratada pelo serviço do assistente, pela política dele.

O termo de adesão ganha o primeiro ponto. Os modelos mudam na [#134](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/134), em trechos opcionais. Com texto novo no termo, a versão dele muda, e o corretor a aceita ao autorizar de novo.

### 8. Conferência

Os schemas, os exemplos e o `tool-v1.json` da Imobiliária Aberta v0.12.0 entram em `test/fixtures/marketplace-v1/`. Os testes validam contra eles a definição da ferramenta e as respostas em todos os estados, e cobrem os casos de conformidade do contrato que o schema não alcança. O MCP Inspector confere o servidor na [#88](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/88).

---

## Alternativas consideradas

### A — Ligada por padrão — *rejeitada porque* entregar ofertas a agentes muda a política de privacidade e o termo, que são do operador. Ele precisa escolher.

### B — Ligar pelo painel — *rejeitada porque* a configuração da vitrine fica só em variáveis de ambiente, e o painel cuida só de sites e contas.

### C — SDK oficial do MCP — *rejeitada por ora.* O pacote do servidor (`@modelcontextprotocol/server` 2.5.0) traz o `zod`, uma segunda biblioteca de schemas ao lado do TypeBox, e o OpenTelemetry, para atender cinco métodos sem sessão. A Imobiliária Aberta faz o mesmo papel com cerca de 300 linhas. Volta à mesa se os cards ([#91](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/91)) ou uma versão nova do protocolo pedirem bem mais que isso.

### D — Só a versão mais nova do protocolo — *rejeitada porque* um cliente que ainda começa pelo `initialize` não conectaria, e não sabemos qual geração cada assistente usa.

### E — OAuth do visitante — *rejeitada porque* exigiria conta de visitante e um servidor de autorização para proteger dados públicos. Volta se um dia houver algo da pessoa, como favoritos.

### F — Endereço secreto no piloto — *rejeitada porque* o endereço aparece em logs e na configuração do assistente, e não vale como proteção.

### G — Consultar os feeds a cada pergunta — *rejeitada porque* a resposta dependeria do site mais lento, cada pergunta viraria centenas de pedidos, e a chave de cada site permite 60 por minuto.

### H — Reaproveitar o texto livre de `/busca` para a localidade — *rejeitada porque* ele procura também no título e na descrição. Uma oferta de outra cidade que cita "Porto Seguro" no texto apareceria na busca por Porto Seguro.

### I — Tratar como parcial também o site que não autorizou — *rejeitada porque* toda resposta seria parcial para sempre, e o aviso perderia o sentido.

### J — Limitar por pessoa, com o identificador do ChatGPT — *rejeitada porque* só esse assistente o manda, qualquer cliente pode forjá-lo, e a vitrine passaria a tratar um dado de pessoa sem precisar.

### K — Guardar os filtros para estatística — *rejeitada porque* a localidade é texto livre vindo de uma conversa. O log sem filtros responde ao que a operação precisa.

---

## Consequências

### Positivas

- O operador decide, e quem não liga não nota diferença nenhuma.
- A escolha do corretor passa por uma regra só, testada num lugar só, e a falta de informação nunca expõe uma oferta.
- A vitrine não guarda o que as pessoas procuram pelos agentes.
- Nenhuma dependência nova, e nenhum serviço novo no Compose.

### Negativas / trade-offs

- Cada corretor já conectado precisa autorizar de novo, e alguns precisam atualizar o site antes.
- O projeto acompanha por conta própria as versões novas do MCP.
- Sem login, não dá para cortar um cliente só. O operador filtra no proxy ou desliga a busca.
- Um cliente abusivo pode gastar o total da hora em 10 minutos e deixar os demais sem a busca até a hora virar. As páginas não são afetadas.
- Uma oferta com o endereço em `www.` num site conectado sem `www.` aparece na página e não vai a agentes.
- Sem registro dos filtros, não dá para saber o que as pessoas procuram e não encontram.

---

## Plano de execução

| Issue | Entrega |
| --- | --- |
| [#86](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/86) | Filtro de mínimo de quartos, na busca do visitante e na de agentes |
| [#133](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/133) | Item 1 (variável e capacidade), a marca e a regra única do item 4, e a situação por site do item 5 |
| [#134](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/134) | Orientação ao corretor, painel, `/conectar` e os modelos do item 7 |
| [#88](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/88) | Servidor MCP e ferramenta: itens 2, 3, 5, 6 e 7, e o resto do item 4 |
| [#89](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/89), [#90](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/90) | Piloto no ChatGPT, com um e com dois anunciantes |
| [#91](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/91), [#92](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/92) | Cards, e o guia de publicação, com a verificação do domínio e o endereço público do assistente (`assistant_uri`) |

As seções novas dos blueprints ficam `planned` até cada issue. A #133 declara a capacidade antes de a #88 trazer o servidor: as duas precisam sair na mesma versão.

---

## Riscos

- **O modelo distorce a resposta.** A vitrine não controla a frase final. Mitigação: unidade do preço, custo não informado, cobertura e falha vão em campos próprios, e as `instructions` repetem as regras. O piloto confere.
- **Cópia do catálogo.** Os limites a encarecem, sem impedi-la: combinando filtros, o total de uma hora ainda alcança muitas ofertas. As páginas públicas já permitem o mesmo. O operador pode baixar o total.
- **Texto malicioso num anúncio.** Com vários anunciantes, o título pode tentar dar ordens ao modelo. Mitigação: só título, nome e localização saem como texto livre, nunca misturados à descrição da ferramenta nem à `message`, e a ferramenta só lê.
- **Regras do diretório.** Elas mudam, e a aprovação não depende do projeto. Dois pontos a conferir na #92: as diretrizes pedem `openWorldHint: true` para dados públicos, e o contrato traz `false`; e pedem que horários só saiam quando necessários, e o contrato exige `readAt`. Uma mudança aqui é proposta na Imobiliária Aberta, dona do contrato.
- **Desempenho da localidade.** A comparação por trecho não tem índice hoje. A #88 mede com o volume de referência (50 mil ofertas) e, se for preciso, cria uma coluna.
- **Política desatualizada.** A vitrine não tem como conferir se o texto do operador fala de agentes. Mitigação: o aviso no `.env.example`, nos modelos e no guia.
