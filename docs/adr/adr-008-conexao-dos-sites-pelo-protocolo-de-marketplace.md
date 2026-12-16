# ADR-008 — Conexão dos sites pelo protocolo de marketplace v1

- **Status:** Aceito
- **Data:** 2026-12-10
- **Deciders:** angelojrp (dono do produto), nos papéis, no fluxo, no consentimento, na aprovação, nas permissões e nas credenciais (issue [#31](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/31)); os detalhes que a issue não fixou (endpoints na origem do `issuer`, `policy_uri` obrigatória, só o final da chave guardado, retentativa da revogação, `actor_kind = system` e os limites de `/conectar`) foram propostos pelo agente e ficam para confirmação na revisão do PR
- **Escopo:** backend
- **Relacionado:** [ADR-001](adr-001-hospedagem-e-stack.md) (itens 4, 5 e 6), [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) (permissões `sites:*` e auditoria), [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md) (itens 1 e 2), [ADR-005](adr-005-municipios-pela-tabela-do-ibge.md), [ADR-006](adr-006-contrato-do-tema.md), [ADR-007](adr-007-autenticacao-local-ou-oidc.md) (biblioteca `openid-client`), [especificação do protocolo v1](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.8.0/docs/api/marketplace/README.md) e [ADR-019](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.8.0/docs/adr/adr-019-conexao-a-marketplaces-por-oauth.md) da Imobiliária Aberta, épico [#27](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/27), issues [#33](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/33) e [#34](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/34). O [ADR-009](adr-009-leitura-pelo-feed-v2.md) ajusta os itens 1 e 3: o feed lido é o **v2**, o documento do cliente declara o aviso de mudança e a versão mínima da Imobiliária Aberta passa a ser a **v0.10.0**. O [ADR-012](adr-012-termo-de-adesao-no-painel.md) ajusta o item 2: o termo de adesão e a versão dele vêm do painel, quando publicados lá. O [ADR-013](adr-013-publicacao-por-municipio.md) ajusta o item 7: o texto padrão da conexão aprovada explica as ofertas escondidas pelo município. O [ADR-015](adr-015-busca-por-agentes-de-ia.md) acrescenta ao item 3 a capacidade opcional `agents.search`. O [ADR-017](adr-017-adaptadores-de-outros-formatos.md) ajusta os itens 2, 5 e 6: o operador cadastra os próprios adaptadores, com a chave deles, sem mudar a conexão dos sites

---

## Contexto

Os ADRs 001, 002 e 003 partem de um cadastro manual: o operador da vitrine cola, no painel, a chave `ore_feed_` de cada site, aceita o termo de adesão em nome do corretor e testa a conexão. A Imobiliária Aberta v0.8.0 trocou a chave colada pelo **protocolo de marketplace v1**, baseado em OAuth 2.0:

- a **instalação do corretor** é o servidor de autorização e do feed. O dono consente na própria instalação e ela emite a chave;
- o **marketplace** (a vitrine) é um **cliente público**, sem segredo, identificado por um documento de metadados cujo endereço é o `client_id`;
- consentimento e aprovação são separados: a chave vale desde o consentimento, e o marketplace decide à parte se e quando exibe as ofertas, informando a instalação por um endpoint de status;
- a especificação lista a vitrine como implementação de exemplo de marketplace.

O plano antigo deixa de valer: o operador não recebe chave de ninguém, e a vitrine passa a ter de publicar documentos, receber o retorno do OAuth e responder o status. As forças em jogo:

- **Quem prova a posse do site.** No cadastro manual, o operador confiava na palavra do corretor. No protocolo, só o **dono logado na instalação** consente, e a origem do `issuer` é a do site. A vitrine não precisa de contas de corretor.
- **Entrada anônima na rede.** Qualquer visitante informa um endereço e a vitrine o busca. É entrada de usuário, com risco de SSRF e de abuso, e exige as proteções do ADR-001 (item 6) mais limites próprios.
- **Moderação.** Conectar é aberto a qualquer corretor. Quem decide o que aparece é o operador, e o padrão precisa ser conservador.
- **Credenciais novas.** Além da chave do feed, a vitrine gera o `connection_token`, que a instalação usa para consultar o status.
- **Dados pessoais** (ADR-003): o estado da conexão decide o que fica guardado, o que é visível e o que é retirado.

---

## Decisão

A vitrine se conecta aos sites pelo **protocolo de marketplace v1**, como cliente público. O contrato dos documentos, das respostas e dos limites é a [especificação v1](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.8.0/docs/api/marketplace/README.md), referência normativa dos detalhes do protocolo. Este ADR fixa o que é **da vitrine**: papéis, quem conecta, o que ela publica, estados, credenciais, aprovação, rede e biblioteca.

### 1. Papéis

| Papel OAuth | Quem |
| --- | --- |
| Servidor de autorização e do recurso | A instalação do corretor (o site) |
| Dono do recurso | O dono da instalação, que consente na tela dela |
| Cliente | A vitrine: **cliente público, sem segredo**, com PKCE `S256`, `state` e conferência de `iss` ([RFC 9207](https://www.rfc-editor.org/rfc/rfc9207)) |

- O `client_id` da vitrine é `PUBLIC_URL` + `/oauth/client.json`. Não há cadastro prévio na instalação.
- O **feed continua o v1** (`GET /api/marketplace/v1/offers`, Bearer). [Nota do [ADR-009](adr-009-leitura-pelo-feed-v2.md): substituído pelo feed v2.] A vitrine o lê no `imobiliaria_aberta.feed_endpoint` dos metadados da instalação (`/.well-known/oauth-authorization-server`) e **nunca monta** o endereço.
- O `issuer` dos metadados precisa ser idêntico à origem usada para buscá-los, e `imobiliaria_aberta.protocol_versions` precisa conter `"1"`. Os endpoints `authorization_endpoint`, `token_endpoint`, `revocation_endpoint` e o `feed_endpoint` precisam ser `https` **na origem do `issuer`**; a vitrine recusa a conexão caso contrário. A especificação não exige isso, mas a chave só deve ser enviada ao site que o dono consentiu.
- A vitrine **não fornece login** a ninguém: o painel segue os ADRs 002 e 007.

### 2. Quem conecta e como

- **Quem conecta é o corretor, sem conta na vitrine.** Dois caminhos: ele digita o endereço do site em **`/conectar`**, ou chega por `connect_uri?site=<origem>` vindo do painel da instalação. No segundo caso o endereço vem preenchido e a página pede confirmação ("Conectar o site X à vitrine?"). O `GET` **não busca nada** e não grava nada: quem muda estado é o `POST`.
- **A posse do site é provada pelo consentimento.** O dono precisa estar logado na instalação e autorizar lá. Sem esse consentimento não há chave e não nasce conexão: o operador **não cadastra** sites nem cola chaves.
- **A sessão do fluxo é anônima.** Um cookie `__Host-` (`HttpOnly`, `Secure`, `SameSite=Lax`, de uso único, com 256 bits aleatórios) aponta para um pedido guardado **no servidor** por até **10 minutos**, com o `state`, o `code_verifier` (cifrado) e a origem do site. `SameSite=Lax`, porque o retorno da instalação é uma navegação de outro site. O pedido é descartado no retorno, qualquer que seja o resultado. Em desenvolvimento sem HTTPS, e só fora de produção, o cookie perde o `Secure` e o prefixo, como no ADR-002.
- **A saída para a instalação e o retorno atravessam uma página de passagem**, não um `302`: a CSP pública tem `form-action 'self'` e o navegador a aplica à cadeia de redirecionamentos de um formulário. A página usa o cabeçalho `Refresh` e um link, sem script, como no retorno do OIDC (ADR-007).
- O `POST /conectar` confere o cabeçalho `Origin` contra `PUBLIC_URL` e tem limite de pedidos por IP e um teto de pedidos abertos, porque cada pedido faz a vitrine buscar um endereço de terceiro. O retorno responde com `Cache-Control: no-store` e `Referrer-Policy: no-referrer`, e o `code` nunca vai para o log (as rotas públicas já não registram a query string).
- **Termo de adesão.** O corretor o aceita em `/conectar`, **antes** de ir à instalação. A versão e a data do aceite ficam no pedido e só são gravadas na conexão **quando a troca do código dá certo**. O aceite substitui o registro manual do operador (`sites:terms`).

### 3. O que a vitrine publica

| Caminho | Documento |
| --- | --- |
| `/oauth/client.json` | Documento de metadados do cliente: `client_name`, `client_uri`, `policy_uri`, `redirect_uris` (`/conectar/retorno`), `scope` `feed.read`, `token_endpoint_auth_method` `none`, `imobiliaria_aberta` com `protocol_versions`, `capabilities`, `connection_status_endpoint` e `region` |
| `/.well-known/imobiliaria-aberta` | Descoberta: `client_id`, `connect_uri` (`/conectar`) e `protocol_versions` |
| `/conectar/retorno` | Retorno da autorização (`GET`, com `code`, `state` e `iss`, ou `error`) |
| `/api/conexoes/status` | Endpoint de status (item 7) |

- O `client_name` vem de `MARKETPLACE_NAME` (sem ela, do nome da vitrine em `theme.json`). A `region` vem de `MARKETPLACE_REGION_STATES` (siglas das UFs) e `MARKETPLACE_REGION_CITIES` (códigos IBGE de 7 dígitos, conferidos contra a tabela do [ADR-005](adr-005-municipios-pela-tabela-do-ibge.md) na inicialização); sem as duas, o campo é omitido. A `policy_uri` vem de `legal.privacyUrl` do tema, resolvida contra `PUBLIC_URL`. Sem política de privacidade configurada, a vitrine registra um aviso na inicialização e `/conectar` responde que a conexão está indisponível, porque o documento do cliente exige `policy_uri`.
- Os documentos são validados nos testes contra os **JSON Schemas da especificação** (`client-metadata-v1` e `marketplace-discovery-v1`), copiados para `test/fixtures/marketplace-v1/`.
- As páginas de `/conectar` são templates públicos novos: a #33 os acrescenta ao catálogo do blueprint de tema e sobe o MINOR da API do tema ([ADR-006](adr-006-contrato-do-tema.md)).

### 4. Uma conexão por origem do site

- A vitrine guarda **uma conexão por origem** do site (esquema, host e porta). A tabela `sites` do blueprint passa a se chamar **`site_connections`** e reúne a identidade do site, a conexão (estado, credenciais, termo) e a fila de leitura (ADR-001, item 4). `offers.site_id` e `site_reads.site_id` seguem com o nome e apontam para ela.
- Autorizar de novo uma origem existente é **reconectar**: a chave e o `connection_token` são trocados **na mesma transação**, e as ofertas são mantidas. A leitura em andamento termina com a chave antiga e não sobrescreve a nova (a conexão guarda uma versão da chave que a leitura confere ao gravar).
- O estado depois de reconectar: `pending` e `approved` ficam como estão; `suspended` continua `suspended` (a decisão do operador vale); `ended` volta para `pending`, ou para `approved` no modo `auto`; **`rejected` volta sempre para `pending`**, mesmo no modo `auto`, para que a recusa não seja desfeita sozinha.
- O pedido abre a tabela **`connection_requests`**, limpa pelo worker (ADR-003).

### 5. Credenciais

- **Chave do feed.** É **opaca**: até 255 caracteres, sem conferir prefixo nem formato. Fica cifrada com `FEED_KEYS` no formato `v1` do ADR-001 (item 5), com o id do site como AAD, e só é decifrada na leitura, na revogação ou na troca. Para exibição, o banco guarda só os **quatro últimos caracteres**: o prefixo não diz nada sobre uma chave opaca.
- **`connection_token`.** É **gerado pela vitrine** a cada autorização, com 256 bits aleatórios em base64url (43 caracteres, dentro do `b64token` da especificação), e enviado no `/oauth/token` como parâmetro de extensão. O banco guarda **só o SHA-256**. O endpoint de status calcula o SHA-256 do token recebido, busca por ele e confere com `timingSafeEqual`. O token em claro nunca é gravado, mostrado nem registrado em log.
- Nenhum dos dois vai a log, URL, tela ou resposta HTTP, e os testes conferem isso.
- Quando uma conexão é recusada ou encerrada e a chave é revogada, o texto cifrado é **apagado** (item 6).

### 6. Aprovação, estados e fim da conexão

`CONNECTION_APPROVAL` define o estado inicial: **`manual` (padrão)** deixa a conexão `pending` até o operador aprovar; `auto` aprova (`approved`) na troca do código.

Os estados são os do protocolo, com o significado e a consequência na vitrine:

| Estado | Chave | Leitura do feed | Ofertas |
| --- | --- | --- | --- |
| `pending` | vale | **lida**, para o operador moderar | guardadas, **não exibidas** |
| `approved` | vale | lida | exibidas (sujeitas às regras de visibilidade) |
| `suspended` | vale | lida | guardadas, **não exibidas** (temporário) |
| `rejected` | **revogada** | não lida | **retiradas** (ADR-003, item 1) |
| `ended` | **revogada** | não lida | **retiradas** |

- **A visibilidade passa a depender da conexão:** uma oferta só aparece quando a conexão está `approved` (além das demais condições do ADR-003 e do blueprint).
- **Recusar** (`pending` → `rejected`) e **encerrar** (qualquer estado ativo → `ended`) revogam a chave na instalação pela [RFC 7009](https://www.rfc-editor.org/rfc/rfc7009), apagam a chave cifrada e retiram as ofertas, numa transação. A revogação busca o `revocation_endpoint` nos metadados da instalação no momento. Se a instalação não responder, o estado muda assim mesmo (a leitura para) e a revogação fica pendente (`revocation_pending`); o worker tenta de novo, até 5 vezes, com espera crescente, e depois registra a falha no histórico do site para o operador ver.
- **Um `401` no feed encerra a conexão** (`ended`) e retira as ofertas. A chave já não vale, então não há revogação. O corretor precisa **autorizar de novo**; a vitrine não tenta recuperar sozinha. Isso substitui a suspensão por chave revogada (`suspended_reason = revoked`) do ADR-003.
- **Suspender** (`approved` → `suspended`) é temporário e **reativável** (`suspended` → `approved`, com leitura imediata). **Remover** o registro (`sites:delete`) só vale para conexões `rejected` ou `ended`: apaga o site, as ofertas, os marcadores e o histórico de leituras (ADR-003, item 2).
- O operador pode escrever uma `message` (texto simples, até 500 caracteres) ao recusar, suspender ou encerrar; sem ela, o endpoint de status usa um texto padrão por estado. A vitrine não oferece `action_url`: não há conta de corretor onde ele possa agir.

### 7. Status que a vitrine informa

`GET /api/conexoes/status`, com `Authorization: Bearer <connection_token>`, responde `200` com `{status, updated_at, message?}` no esquema `connection-status-v1`, com `Cache-Control: no-store`. Token ausente, fora do formato ou desconhecido responde `401` (para a instalação, "não foi possível verificar"). O endpoint tem limite de pedidos por IP e por token e é **somente leitura**: informar o status não muda a conexão. A implementação é a #34.

### 8. Permissões do painel

As permissões `sites:*` do [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) passam a ser:

| Permissão | O que libera | `operator` | `admin` |
| --- | --- | --- | --- |
| `sites:read` | Ver a lista, o estado, as leituras e os erros | ✓ | ✓ |
| `sites:approve` | Aprovar e recusar uma conexão `pending` | ✓ | ✓ |
| `sites:suspend` | Suspender e reativar | ✓ | ✓ |
| `sites:read_now` | Pedir leitura imediata | ✓ | ✓ |
| `sites:end` | Encerrar uma conexão, com revogação da chave na instalação | ✓ | ✓ |
| `sites:delete` | Remover o registro de uma conexão já recusada ou encerrada (ADR-003) | | ✓ |

Saem `sites:write` (não há cadastro nem troca de chave pelo operador), `sites:test` (não há conexão manual para testar) e `sites:terms` (o aceite é do corretor, em `/conectar`). As permissões `accounts:manage` e `audit:read` não mudam. A auditoria passa a registrar: conexão autorizada e reconectada, aprovação, recusa, suspensão, reativação, encerramento (inclusive o `401`), revogação, leitura imediata e remoção. Os eventos que **não têm conta** (a conexão feita pelo corretor, o `401`, as retentativas de revogação) entram com `actor_kind = system` e **sem IP**: o corretor não é usuário do painel, e a vitrine não guarda o IP dele.

### 9. Rede

- Toda chamada a um endereço informado ou descoberto de terceiros usa o **`safe_fetch`** (ADR-001, item 6): só `https`, sem seguir redirecionamentos, IP público conferido depois da resolução do DNS, prazo e limite de tamanho. Isso vale para a busca dos metadados da instalação, a troca do código e a revogação.
- Os metadados da instalação têm limite de **16 KiB** e prazo de **5 s**, como os documentos da especificação.
- `FEED_ALLOW_PRIVATE` continua só para desenvolvimento e testes. [Nota do [ADR-010](adr-010-sites-locais-por-http.md): e para avaliação na própria máquina; nesse modo, sites locais conectam por `http`.] Um **teste de ponta a ponta com uma instalação real** exige `https` público dos dois lados (um túnel): a instalação só aceita endereço privado nos dublês de teste dela, e busca o `client.json` da vitrine em `PUBLIC_URL`.

### 10. Biblioteca

O cliente OAuth usa o **`openid-client` 6**, a mesma biblioteca do modo `oidc` do painel ([ADR-007](adr-007-autenticacao-local-ou-oidc.md)), em modo **`oauth2`** (`algorithm: "oauth2"`, `client.None()`), com `connection_token` como parâmetro extra do `authorizationCodeGrant`. Todas as requisições da biblioteca passam pelo `safe_fetch` (`customFetch`): a biblioteca nunca usa o `fetch` global. Não há dependência nova. A vitrine não implementa nenhum fluxo criptográfico: o PKCE e o `state` são da biblioteca, e o `connection_token` e a cifragem usam só `node:crypto` (ADR-001).

---

## Alternativas consideradas

### A — Manter o cadastro manual da chave e acrescentar o OAuth ao lado — *rejeitada porque* o operador precisaria receber e guardar chaves de terceiros, com o canal de entrega fora da vitrine e sem prova de posse do site. O protocolo dá consentimento do dono, revogação e status sem essa entrega, e a especificação v1 trata a conexão manual como alternativa para quem **não** implementa o protocolo, o que não é o caso da vitrine.

### B — Exigir conta de corretor na vitrine — *rejeitada porque* aumenta a superfície de ataque e os dados pessoais guardados, e vai contra o escopo do épico. O consentimento do dono na instalação já comprova a posse do site.

### C — Aprovar sempre na hora (sem moderação) — *rejeitada como padrão porque* a conexão é aberta a qualquer site da internet, e uma vitrine regional publica ofertas de golpe em nome do portal. `CONNECTION_APPROVAL=auto` existe para quem aceita o risco.

### D — Não ler o feed antes da aprovação — *rejeitada porque* o operador precisa ver o anunciante e as ofertas para decidir, e a especificação diz que a chave vale desde o consentimento.

### E — Retirar as ofertas ao suspender — *rejeitada porque* a suspensão do protocolo é temporária: a vitrine continua lendo e só esconde, e a reativação é imediata, sem releitura completa. Isso inverte a alternativa D do ADR-003 apenas para o estado `suspended`, e o risco de dados parados está abaixo.

### F — Guardar o `connection_token` cifrado, como a instalação — *rejeitada porque* a vitrine só precisa **conferir** o token recebido, não reapresentá-lo. O SHA-256 basta e nada em claro fica no banco.

### G — Redirecionar com `302` ao ir e voltar da instalação — *rejeitada porque* a CSP `form-action 'self'` bloqueia a cadeia de redirecionamentos de um formulário, e o `POST /conectar` é um formulário. A página de passagem resolve sem afrouxar a CSP.

### H — Biblioteca de servidor ou código próprio de cliente OAuth — *rejeitada porque* o `openid-client` já é dependência (ADR-007), cobre PKCE, `state`, `iss` e parâmetros extras, e dispensa fluxo criptográfico escrito no projeto.

---

## Consequências

### Positivas

- O operador não manipula chaves de terceiros. A chave nasce do consentimento do dono e chega cifrada ao banco.
- A vitrine segue um protocolo aberto: o corretor conecta o site sem falar com o operador, e vê o status da aprovação na própria instalação.
- Recusar ou encerrar revoga a chave na instalação, em vez de só parar de ler.
- A moderação tem padrão conservador, e a recusa não se desfaz sozinha.
- Nenhuma dependência nova.

### Negativas / trade-offs

- A vitrine passa a ter rotas **públicas e anônimas** que fazem requisições de saída (`/conectar`), com superfície de abuso que o cadastro manual não tinha. Exigem limites e o `safe_fetch`.
- A vitrine precisa estar acessível por `https` público para a instalação buscar o documento do cliente, inclusive em testes de ponta a ponta.
- Uma conexão `pending` ou `suspended` guarda o payload (dados pessoais do responsável) de ofertas que ninguém vê.
- A chave não expira: um vazamento dura até a revogação.
- Recusar ou encerrar depende de a instalação responder; até lá, a chave continua válida do lado dela.
- Quem perde a chave mestra (ADR-001, item 5) não decifra as chaves: os corretores precisam **autorizar de novo**.

---

## Substitui e ajusta

Os ADRs aceitos não são reescritos; as regras abaixo passam a valer, e cada ADR ganhou uma nota que aponta para este.

| ADR | O que muda |
| --- | --- |
| [ADR-001](adr-001-hospedagem-e-stack.md), item 5 | A chave do feed chega pelo `access_token` do OAuth, não pelo operador. Exibe-se só o final dela (sem prefixo). Perdida a chave mestra, os corretores autorizam de novo. Item 4: o `401` encerra a conexão. Item 6: o mesmo cliente seguro atende a descoberta, a troca do código e a revogação |
| [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md), itens 3 e 6 | Permissões `sites:*` do item 8 deste ADR; ações e atores da auditoria |
| [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md), itens 1 e 2 | `401` encerra a conexão; `rejected` e `ended` retiram as ofertas; `suspended` esconde sem retirar; chave cifrada apagada na revogação; remoção só de conexão encerrada |

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#33](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/33) | Configuração (`MARKETPLACE_NAME`, `MARKETPLACE_REGION_STATES`, `MARKETPLACE_REGION_CITIES`, `CONNECTION_APPROVAL`), documentos públicos, `/conectar` e `/conectar/retorno`, tabelas `site_connections` e `connection_requests`, revogação. Define a fonte do termo de adesão (rota pública e versão) e acrescenta as páginas ao catálogo do tema |
| [#34](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/34) | `/api/conexoes/status` e a moderação no painel, com as permissões do item 8 |
| [#4](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/4) | Mapa de papéis e permissões com as permissões `sites:*` do item 8 e `actor_kind = system` na auditoria. Sem tela nem ação de cadastro de site |
| [#5](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/5) | Leitura de conexões `pending`, `approved` e `suspended` no `feed_endpoint` guardado; `401` encerra a conexão; visibilidade pela conexão `approved` |

---

## Riscos

- **Abuso de `/conectar`** (varredura de rede, esgotamento do `safe_fetch`). Mitigação: `safe_fetch`, limite por IP, teto de pedidos abertos, pedido de 10 minutos e `Origin` conferido. Com proxy sem `TRUST_PROXY`, todos chegam com o mesmo IP e o limite atinge todos: o guia de operação (#11) trata o `TRUST_PROXY`.
- **Moderação frouxa com `auto`.** Qualquer site pode aparecer. O padrão é `manual`, e o guia de operação avisa. A recusa não é desfeita pela reconexão.
- **Revogação que falha.** A chave segue válida na instalação até a revogação dar certo. Mitigação: retentativas pelo worker, estado `revocation_pending` visível no painel e o dono pode desligar a conexão na instalação.
- **Dados de conexões paradas.** `pending` e `suspended` sem fim guardam payloads de ofertas que ninguém vê. O painel mostra a idade do estado, e o operador encerra o que não for decidir.
- **Site de golpe conectado por quem o controla.** Ninguém conecta o site de outra pessoa, porque o consentimento é do dono, na instalação. Mas quem controla um site falso pode conectá-lo, e só a moderação o impede.
- **Rascunho do documento de metadados do cliente (IETF).** O protocolo v1 fixa o que usa. Mudança do protocolo abre a versão `"2"`, e a vitrine anuncia `protocol_versions` explicitamente; suportar outra versão vira ADR novo.
- **Dependência da v0.8.0 da Imobiliária Aberta.** [Nota do [ADR-009](adr-009-leitura-pelo-feed-v2.md): o mínimo passa a ser a v0.10.0.] Instalações mais antigas não falam o protocolo e **não** se conectam. Está no README e no épico.
