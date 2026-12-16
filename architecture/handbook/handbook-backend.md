# Handbook backend

Guia prático para o código em `src/`, os templates do painel, as migrações e os testes. Fonte normativa: [`../blueprint/blueprint-backend.yaml`](../blueprint/blueprint-backend.yaml). Leia este handbook **antes** de codificar.

> **Status:** o esqueleto (#3) criou os três processos, a configuração, o banco com as migrações iniciais (extensões, municípios do IBGE e batimento do worker), o motor Liquid, a página inicial e o `/healthz`. A #33 trouxe a cifragem (`src/crypto/`), o cliente seguro (`src/net/`) e a conexão dos sites pelo protocolo de marketplace v1 (`src/connections/`). A #4 trouxe o painel no modo `local`: contas, sessões, papéis, auditoria e a limpeza do painel (`src/auth/`, `src/authz/`, `src/audit/`, `src/housekeeping/` e `src/routes/panel/`). A #34 trouxe o status da conexão e a moderação dos sites no painel (`src/sites/`). A #44 trouxe a tabela de ofertas, o contrato do feed (`src/feed/`), a gravação, os marcadores e a visibilidade (`src/offers/`), a resolução do município e o comando `read-site`. A #5 trouxe a fila de leitura no worker (`src/queue/`), o `401`, o `429`, a espera crescente, o histórico `site_reads`, o site parado e a limpeza das ofertas. A #75 trocou o feed v1 pelo **v2**: a leitura completa por páginas (a *passada*), com retirada por marcação. A #94 trouxe a busca por ids e a fila de avisos de mudança (`change_notices`), e a #95, a rota que os recebe e os avisos no painel. A #82 trouxe o termo de adesão editado no painel (`src/terms/`). A #131 trouxe a publicação por município (`src/cities/`), e a #132, a tela dela no painel e as contagens. A #32 trouxe a entrada no painel pelo provedor de identidade (`src/auth/oidc-*.ts` e `src/routes/panel/oidc.ts`). A #128 trouxe a API de leitura e as chaves dela (`src/api/` e `src/routes/api/`). As seções marcadas como *planned* descrevem as regras decididas; as issues seguintes preenchem os detalhes reais e mudam o status. O layout de `src/` está em `project_structure` do [blueprint de backend](../blueprint/blueprint-backend.yaml), e os comandos no [guia de desenvolvimento](../../docs/desenvolvimento.md).

---

## 1. Os três processos

A mesma imagem roda três processos ([ADR-001](../../docs/adr/adr-001-hospedagem-e-stack.md), item 9):

| Processo | Entrada | Faz | Não faz |
| --- | --- | --- | --- |
| `web` | `src/web.ts` | Páginas públicas, painel, `/healthz` | Ler feed em segundo plano, migrar o banco |
| `worker` | `src/worker.ts` | Fila de leitura dos feeds, fila da cópia das fotos (ADR-011), limpeza (ADR-003), batimento | Servir HTTP, renderizar páginas |
| `cli` / `migrate` | `src/cli.ts` | Migrações, chave mestra, contas, leitura sob demanda, healthcheck | Ficar rodando |

**Faça:** coloque a regra de negócio em módulos compartilhados (`src/feed/`, `src/offers/`...) e deixe os arquivos de entrada só com a montagem.
**Não faça:** um módulo que sabe se está no `web` ou no `worker`; um agendador dentro do `web` (alternativa Q do ADR-001).

---

## 2. Configuração *(planned)*

- Toda variável passa pelo schema TypeBox em `src/config.ts`. Variável nova entra no schema, no `.env.example` (com valor fictício) e na tabela do [handbook de infra](handbook-infra.md#3-variáveis-de-ambiente) no mesmo PR.
- Conferência que precisa do banco (como `MARKETPLACE_REGION_*` contra a tabela do IBGE) roda no `web.ts`, depois de abrir o banco, e falha com `ConfigError`, como as demais.
- A configuração não fica no banco. O painel cuida só de sites, contas, do termo de adesão, que é conteúdo com histórico ([ADR-012](../../docs/adr/adr-012-termo-de-adesao-no-painel.md)), da publicação por município, que é moderação com auditoria ([ADR-013](../../docs/adr/adr-013-publicacao-por-municipio.md)), e das chaves da API de leitura, que são credenciais ([ADR-014](../../docs/adr/adr-014-api-de-leitura.md)).
- O erro de configuração diz **qual** variável falhou, sem ecoar o valor.

---

## 3. Banco e migrações *(planned)*

1. Altere o schema Drizzle.
2. Gere a migração com o drizzle-kit e **revise o SQL** no PR.
3. Mudança incompatível: expanda numa versão e contraia na seguinte. A imagem anterior precisa funcionar com o banco migrado.
4. Não aplique migração no `web` nem no `worker`. Só o serviço `migrate` migra.

**Modelo das ofertas:** colunas de consulta mais o `payload` em `jsonb` ([ADR-001](../../docs/adr/adr-001-hospedagem-e-stack.md), item 3). Um campo do payload só vira coluna quando precisa de filtro ou ordenação frequente. A oferta retirada é um **marcador**, com payload e colunas de busca `null` ([ADR-003](../../docs/adr/adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md)).

**Faça:** `timestamptz` em UTC, dinheiro em centavos, `CHECK` nos enumerados (`status`, `role`). A tabela `offers` tem um `CHECK` (`offers_marker_check`) que impede oferta ativa sem payload e marcador com payload: grave o marcador sempre pelas funções de `src/offers/store.ts`.
**Não faça:** tabelas para os dados das fotos, das características ou do responsável (alternativa M do ADR-001; a `offer_photos` do [ADR-011](../../docs/adr/adr-011-copia-local-das-fotos.md) guarda só o estado da cópia dos arquivos); colunas geradas com `unaccent` (não é imutável).

---

## 4. Conexão e leitura do feed *(#5, #75, #94)*

A vitrine lê **só o feed v2** ([ADR-009](../../docs/adr/adr-009-leitura-pelo-feed-v2.md)) e pede a Imobiliária Aberta v0.11.0 ou superior, com o feed 2.1 ([ADR-011](../../docs/adr/adr-011-copia-local-das-fotos.md)). O 2.0 continua sendo lido, e o 2.2 traz a [marca para agentes](#marca-para-agentes-133). A leitura completa de um site é uma **passada**: todas as páginas, até `nextCursor` nulo.

### Fluxo de uma passada

1. A cada ciclo de 15 s, o worker completa o pool de leituras (`createFeedQueue`, até `FEED_CONCURRENCY`). `claimDueSites` reivindica as conexões `pending`, `approved` ou `suspended` com chave, sem espera em vigor (`retry_at`) e com `next_read_at` vencido ou aviso pendente, com `SELECT ... FOR NO KEY UPDATE SKIP LOCKED`, grava `lease_until` e **fecha a transação**.
2. `serveClaimed` faz a passada, se ela venceu, ou atende os [avisos pendentes](#avisos-de-mudança-e-busca-por-ids-94-95). A passada anota o **início** (`passStart`) e os avisos já pendentes, que ela cobre ao terminar. As leituras correm fora do ciclo: uma leitura lenta não atrasa o batimento. Quando uma termina, o pool reivindica a próxima.
3. Para cada página: espera 1,2 s desde o início do pedido anterior, **renova a concessão** (`renewLease`) e pede `limit=200` com o cursor da página anterior ao `feed_endpoint` guardado, pelo **cliente seguro** (`src/net/`). Tudo isso fica em `SiteSession.get`.
4. Valida a página e cada oferta pelo contrato, **mantendo campos desconhecidos**. Valor que o banco não grava não pode derrubar a página inteira: `cityCode` fora da faixa do IBGE é ignorado, o ano `0000` recusa a oferta, datas no futuro valem o momento da leitura nas colunas e a busca textual usa só os primeiros 100 mil caracteres da descrição e dos campos.
5. Grava a página numa transação (`storeOffers`): as ofertas que mudaram (`payload_hash`, a marca para agentes ou os quartos), `confirmed_at` em **todas** as válidas e o `advertiser`.
6. **Só depois da última página** (`finishPass`), numa transação: transforma em marcador as ofertas que a passada não confirmou, grava o sucesso do site, o próximo `next_read_at` e o histórico `site_reads`.

**Por que por marcação:** numa página, uma oferta que falta não quer dizer nada. A retirada compara `confirmed_at` com o início, e por isso vale igual para as ofertas das páginas e para as que uma busca por ids trouxer no meio da passada.

### Respostas

| Situação | Ofertas | Site |
| --- | --- | --- |
| Última página lida | Atualizadas página a página; as que saíram viram marcador só agora | Zera as falhas, grava `last_success_at` e agenda a leitura na fase do site |
| Oferta inválida ou acima de `FEED_MAX_OFFER_BYTES` | Só ela é recusada; se estava gravada, sai no fim da passada | Aviso (id e motivo) no histórico e no resumo em `last_error` |
| Rede, prazo, `4xx`, `5xx`, página inválida, em qualquer página | **Nenhuma é retirada**; o que já foi gravado fica | Espera crescente: 1 min dobrando, até 1 h (ou o intervalo, se menor). A próxima passada recomeça do início. A partir de 3 falhas, aparece com problema |
| `404` ou versão que não é a 2 | **Mantidas** | Também com espera crescente; o erro diz que o corretor precisa atualizar o site, se for o caso, e conectá-lo de novo (o `feed_endpoint` só muda na reconexão) |
| `400 invalid_cursor` | **Mantidas** | Recomeça na hora, com novo início, uma vez por passada; na segunda, é falha |
| 100 páginas, 10 minutos ou cursor repetido | **Mantidas** | Falha do site |
| `429` | **Mantidas** | Espera crescente, ou o `Retry-After`, o que for maior |
| `401` | Viram marcadores | Conexão encerrada (`ended`) e chave apagada, na mesma transação, com auditoria `site.ended_by_feed`; o corretor autoriza de novo ([ADR-008](../../docs/adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md), item 6) |
| A conexão mudou no meio (reconectada, recusada, encerrada) ou a concessão venceu e outra leitura assumiu | Nenhuma é retirada pela passada | A passada para ali; o histórico registra `discarded` |
| O worker encerrou no meio | Nenhuma é retirada | Termina o pedido em andamento, libera a concessão e continua vencido na fila, sem contar falha; o histórico registra `interrupted` |
| Sem sucesso há mais de `SITE_STALE_AFTER` | Ocultadas (não apagadas) | O painel avisa; voltam na próxima leitura com sucesso |
| Sem sucesso há mais de `SITE_STALE_RETIRE_AFTER` (sem nenhum sucesso, conta da conexão) | Viram marcadores (limpeza de hora em hora) | — |

### Agenda *(src/queue/schedule.ts)*

- **Distribuição:** cada site tem uma fase fixa no intervalo, tirada do SHA-256 do id. Depois de um sucesso, a próxima leitura é o primeiro instante da fase a pelo menos meio intervalo de agora. Lido na fase, o site volta exatamente um intervalo depois; uma leitura fora dela (a primeira depois da conexão, a reativação, o "Ler agora") devolve o site à fase. Assim as leituras ficam espalhadas, mesmo depois de o worker ficar parado.
- **Falha:** `backoffDelay` dá 1, 2, 4, 8, 16, 32 min e depois 1 h (ou o intervalo, se for menor). O `Retry-After` (segundos ou data HTTP, teto de 24 h) só alonga a espera.

| Arquivo | O que faz |
| --- | --- |
| `src/queue/feed-queue.ts` | Pool das leituras: `fill` (reivindica até completar), `idle` e `stop` (avisa as leituras em andamento, que param antes do pedido seguinte) |
| `src/queue/schedule.ts` | `sitePhase`, `nextReadAfterSuccess`, `backoffDelay` e `parseRetryAfter` |
| `src/sites/lease.ts` | A concessão do site: `lockLeased` (trava e confere, no começo de toda gravação), `renewLease` (antes de cada pedido) e `releaseLease` |
| `src/sites/reads.ts` | `recordRead` (na transação do resultado, até 100 avisos) e `listReads` (painel, só as passadas) |
| `src/sites/notices.ts` | Gravações de `change_notices`: `enqueueNotice`, os pendentes, o resultado, a falha e o descarte |

**Faça:** use o mesmo código para o worker (`claimDueSites` + `serveClaimed`), o `read-site` do CLI (`readSite`) e o "Ler agora" do painel (agenda para a fila), respeitando a concessão; grave o histórico na transação do resultado com `recordRead`; faça **qualquer** pedido ao feed por `SiteSession.get`, que renova a concessão e respeita o espaçamento, e comece toda gravação por `lockLeased`.
**Não faça:** retirar ofertas antes da última página ou numa falha temporária; chamar `finishPass` sem ter lido `nextCursor` nulo; guardar o cursor para continuar depois; pôr o cursor no log; esperar as leituras dentro da tarefa do ciclo; seguir redirecionamento; pôr a chave na URL; usar `fetch` global ou outro cliente HTTP para falar com um site; guardar no histórico dado da oferta, URL, cabeçalho ou corpo da resposta.

### Gravação das ofertas *(#44, #75)*

A reivindicação (`claimSite` para o CLI, `claimDueSites` para a fila) é separada da leitura (`readClaimed`), que é a mesma nos dois casos.

| Arquivo | O que faz |
| --- | --- |
| `src/feed/contract.ts` | Schema TypeBox do feed v2 (compilado), `parseFeedPage`, `parseFeedRequestError` (o `error` do `400`), `checkFeedOffer(s)`, `checkOfferUrl` e o `payload_hash` |
| `src/feed/read.ts` | `readSite` (CLI: reivindica pelo id, com auditoria) e `claimDueSites` (fila); `serveClaimed` (a passada ou os avisos) e `readClaimed` (só a passada), página a página, com os limites e o `invalid_cursor`; `findSiteId` (id ou origem) |
| `src/feed/session.ts` | `SiteSession`: todo pedido ao feed passa por `get` (espaçamento, encerramento do worker, renovação da concessão, chave, `401`, `429`) |
| `src/feed/notices.ts` | `readNotices` e `readNoticesBetweenPages`: a busca por ids e o atendimento dos avisos |
| `src/feed/stop.ts` | `stopReading`: grava a falha com a espera, o `401`, o descarte ou a interrupção, igual para a passada e para os avisos |
| `src/feed/tally.ts` | `PassTally`: contagens, avisos e resumo da leitura, somados a cada resposta |
| `src/offers/store.ts` | `passStart` (início da passada), `storeOffers` (transação por resposta do feed; com `requestedIds`, a da busca por ids), `storeAdvertiser`, `finishPass` (retirada e sucesso) e `retireAllSiteOffers` (recusa e encerramento) |
| `src/offers/slug.ts` | Slug `<titulo-normalizado>-<id-curto>` e id curto (12 dígitos hexadecimais do id interno) |
| `src/offers/visibility.ts` | `visibleOfferCondition` e `visibleOffers`: a regra de visibilidade das consultas públicas; `agentOfferCondition`: a das ofertas que podem ir a agentes de IA (#133) |
| `src/places/resolve.ts` | `CityResolver`: resolução do município pela tabela do IBGE, com cache por leitura |

**Validação ([ADR-001](../../docs/adr/adr-001-hospedagem-e-stack.md), item 3):**

- O schema confere os campos do contrato e **mantém os desconhecidos**. Não ponha `additionalProperties: false` e não remova campos do payload. A única exceção são as fotos inválidas (com esquema recusado ou fora do contrato), que saem do payload gravado.
- `null` é ausência: o campo anulável pode faltar, e a lista `null` é lista vazia. Obrigatório com `null` é campo faltando. O `nextCursor` é a exceção: precisa vir, porque uma página sem ele pareceria a última.
- Centavos inteiros e datas ISO 8601 em UTC (`Z` ou `+00:00`).
- A oferta acima de `FEED_MAX_OFFER_BYTES`, fora do contrato, com texto que o PostgreSQL não guarda (`\u0000` ou Unicode malformado), com id repetido na página ou com `url` que não é `https:` no domínio do site (o mesmo host, com ou sem `www.`) é **recusada sozinha** e não é confirmada. Se estava gravada, vira marcador no fim da passada.
- JSON inválido, página fora do contrato ou MAJOR diferente de 2 é **falha da leitura**: as ofertas ficam como estão.

**Gravação:** `storeOffers` trava a conexão, confere o estado, a `key_version` e a concessão, grava as ofertas que mudaram (upsert por `site_id` e `offer_id`), anota `confirmed_at` em todas as válidas, inclusive as de `payload_hash` igual, e atualiza `advertiser` e `offer_count`. Numa página, ela **nunca retira** nada; numa busca por ids, retira só os ids pedidos que não voltaram válidos. `finishPass` faz as mesmas conferências, transforma em marcador as ofertas ativas com `confirmed_at` nulo ou anterior ao início e atualiza `offer_count`, `last_read_at`, `last_success_at`, `last_result` (`ok` ou `partial`) e `last_error`. Uma conexão encerrada ou reconectada no meio da leitura **para a passada**: nada mais é gravado.

**Relógio:** o início da passada é o maior entre o relógio e o maior `confirmed_at` do site mais 1 ms, e `confirmed_at` nunca é gravado antes do início. Assim, um ajuste do relógio não retira o que acabou de chegar nem deixa no ar o que saiu do feed.

**Registro:** as recusas vão para o log e para os avisos do `site_reads` (id da oferta e motivo, nunca dados dela) e para o resumo em `last_error`. A falha da leitura grava o código em `last_result`, um texto sem URL, cabeçalho, chave nem corpo em `last_error`, soma `consecutive_failures` e agenda a próxima leitura com a espera crescente. A passada interrompida registra em `site_reads` as páginas e as ofertas que gravou até parar.

**Faça:** chame `readSite` ou `claimDueSites` + `readClaimed` (com a reivindicação) em vez de ler o feed por conta própria; use `retireAllSiteOffers` dentro da transação que fecha a conexão; acrescente condições de visibilidade em `visibleOfferCondition`.
**Não faça:** gravar oferta fora de `storeOffers`; retirar por ausência fora de `finishPass` ou de uma busca por ids (`requestedIds`); mudar o `id` de uma oferta existente; guardar a oferta recusada; registrar o payload, a chave ou o corpo da resposta no log.

### Marca para agentes *(#133)*

O feed 2.2 traz `shareWithAgents` em cada oferta, só para a conexão que o corretor autorizou depois de a vitrine declarar `agents.search` ([ADR-015](../../docs/adr/adr-015-busca-por-agentes-de-ia.md), itens 4 e 5). `storeOffers` grava duas coisas em toda resposta, da passada ou da busca por ids, com a busca por agentes ligada ou não:

| Coluna | Valor |
| --- | --- |
| `offers.share_with_agents` | `true` só quando o campo é o booleano `true`. Ausente, `null` ou outro tipo vale `false`, sem recusar a oferta |
| `site_connections.agents_authorized` | O site autorizou agentes? `true` se alguma oferta da resposta trouxe o campo, com qualquer dos dois valores; `false` se nenhuma trouxe; `null` (não se sabe) até a primeira oferta depois da última autorização. Resposta sem ofertas não muda o valor |

Mudar a escolha no site do corretor gera `offers.changed`, e a busca por ids traz a marca nova. O `updatedAt` da oferta **não** muda.

**Faça:** teste com a oferta que sai dos agentes e continua na página (`test/agent-offers.test.ts`).
**Não faça:** deduzir a marca de uma leitura anterior ou do `updatedAt`; usar `agents_authorized` no lugar da marca para decidir se uma oferta vai a um agente; tratar `agents_authorized` nulo como `false`.

### Avisos de mudança e busca por ids *(#94, #95)*

O aviso diz **quais** ofertas mudaram; a vitrine busca só essas ([ADR-009](../../docs/adr/adr-009-leitura-pelo-feed-v2.md), itens 6 a 8). As regras normativas estão em `worker_queue` do [blueprint de backend](../blueprint/blueprint-backend.yaml), e as da rota, em `connections`.

1. `POST /api/conexoes/avisos` confere o `connection_token`, valida o corpo, chama `enqueueNotice` e responde `202`. Nada mais.
2. `enqueueNotice` grava em `change_notices`. O `eventId` repetido no mesmo site só soma em `repeats`.
3. O worker reivindica o site e atende os pendentes juntos, com a mesma concessão da passada. Se uma passada estiver em andamento, quem a faz os atende entre duas páginas.
4. Cada grupo atendido deixa uma linha `kind = notices` em `site_reads`, com as buscas.

| Tipo | O que o worker faz | Resultado |
| --- | --- | --- |
| `offers.changed` | Busca os ids, 100 por pedido, em `{feed_endpoint}/lookup`. Grava o que voltou e retira só os **pedidos** que não voltaram ou foram recusados | `done` |
| `advertiser.changed` | Vale qualquer resposta do feed pedida depois do aviso; sem nenhuma, pede uma página com `limit=1` e grava só o anunciante | `done` |
| `catalog.reset` | Antecipa a passada, para já ou para 5 minutos depois da última | `done` |
| `connection.revoked` | É o primeiro. Pede `limit=1`; só um `401` encerra a conexão | `not_confirmed`, ou `done` com o `401` |

| Situação | O que acontece |
| --- | --- |
| Passada vencida, ou mais de 1.000 ids pendentes | A passada vem no lugar das buscas e, ao terminar, dá por atendidos (`covered`) os avisos que já estavam pendentes quando ela começou |
| Busca com erro, `429` ou prazo vencido | Nada é retirado. Todo o trabalho do site espera (`retry_at`) 1, 2, 4 e 8 minutos, ou o `Retry-After`, se for maior |
| Passada que vem depois de uma falha | Depois da primeira página, busca também as ofertas dos avisos que já estavam pendentes, menos os que já falharam numa busca: a passada pode falhar de novo |
| Quinta falha | O aviso sai da fila (`gave_up`), e a passada é antecipada para cobrir o que faltou |
| Busca que falha entre duas páginas | Interrompe a passada e conta também como falha dela |
| Conexão recusada, encerrada ou reconectada | O aviso pendente é descartado (`connection_closed` ou `reconnected`), e a resposta em andamento não é gravada |
| O worker encerrou no meio | O que foi gravado fica; os avisos incompletos continuam pendentes, sem contar falha |

**Por que a passada anota os ids dos avisos pendentes, e não a hora:** `received_at` vem do relógio do `web`, e o início da passada, do relógio do `worker`. A lista de ids não depende de os dois estarem iguais.

**Faça:** use `SiteSession` também nas buscas; grave o que voltou com `storeOffers`, passando os ids pedidos e o início da passada em andamento; trave a conexão com `FOR NO KEY UPDATE` ao gravar (`lockLeased`), para a rota do aviso não esperar; grave o resultado do aviso na mesma transação da resposta que o atendeu; descarte os pendentes (`discardPendingNotices`) na transação que fechar ou reconectar a conexão.
**Não faça:** publicar, retirar ou encerrar com base no conteúdo do aviso; usar `occurred_at` para ordenar ou descartar; deixar um aviso pendente sem `retry_at` depois de uma falha (o site voltaria na hora para a fila); chamar um site dentro da rota do aviso; gravar o aviso recusado (`400`, `401`, `413` ou `429`) no banco; pôr o token ou o corpo do aviso no log.

#### Rota do aviso *(#95)*

A instalação manda `Authorization: Bearer <connection_token>` e um corpo no esquema `change-notice-v1`. As recusas seguem esta ordem, e nenhuma grava nada:

| Conferência | Resposta |
| --- | --- |
| Mais de 120 pedidos por minuto do IP | `429` com `Retry-After` |
| Token ausente, fora do formato ou desconhecido | `401`, o mesmo do status |
| Mais de 30 avisos por minuto da conexão | `429` com `Retry-After` |
| Corpo acima de 16 KiB | `413` |
| Corpo fora do esquema | `400` |

Aceito, responde `202` sem corpo: o aviso entra na fila, soma uma repetição (`eventId` já recebido) ou entra descartado (conexão `rejected` ou `ended`). O token e o limite por conexão são conferidos **antes de ler o corpo** (`preParsing`). Os formatos `uuid` e `date-time` são conferidos em `change-notice.ts`, porque o JSON Schema só os anota.

O detalhe do site no painel mostra os 20 últimos avisos, com o resultado ou o motivo do descarte. Eles não entram na auditoria.

### Cópia local das fotos *(#118, #119, #80 e #81)*

A vitrine guarda a própria cópia das versões reduzidas das fotos ([ADR-011](../../docs/adr/adr-011-copia-local-das-fotos.md)), e a oferta só aparece depois da cópia. As regras normativas estão em `photo_storage`, `photo_copy`, `photo_serving` e `photo_check` do [blueprint de backend](../blueprint/blueprint-backend.yaml).

| Arquivo em `src/photos/` | O que faz |
| --- | --- |
| `plan.ts` | `planPhotos(payload.photos, max)`: quais fotos e versões copiar, e a identidade de cada foto (`sourceHash`) |
| `state.ts` | `syncOfferPhotos` (dentro do `storeOffers`), `refreshPhotosReady`, `releaseOfferPhotos`, `requeueFailedPhotos` e `queueStoredOffers` (ofertas de antes desta versão) |
| `copy.ts` | `claimPhotoSites` e `copySitePhotos`: o turno de um site, com 2 downloads ao mesmo tempo |
| `download.ts`, `jpeg.ts` | O download pelo `safe_fetch` e a conferência do arquivo |
| `space.ts` | Para a cópia no `PHOTOS_MAX_BYTES` ou com menos de 2 GB livres |
| `cleanup.ts` | Apaga os arquivos das fotos soltas |
| `check.ts` | A conferência entre o disco e `offer_photos`, ao iniciar o worker e uma vez por dia |
| `gallery.ts` | `copiedPhotosColumn()` e `hasCopiedPhoto()`: as fotos copiadas nas consultas das páginas |
| `report.ts` | As contagens, os avisos e o espaço, para o painel |
| `storage.ts` | `createDiskStorage(config.photos.dir)`: `write`, `open`, `delete` e `list`, com o nome de `photoFileName(id, largura)`; `storageProblem`, a conferência da pasta no início do worker |

O fluxo:

1. `storeOffers` compara as fotos do payload com `offer_photos`, na mesma transação: endereço novo vira `pending`, foto que saiu perde o vínculo (`offer_id` nulo).
2. A fila de fotos (`src/queue/photo-queue.ts`) pega um site `approved` com foto vencida e baixa as versões, oferta por oferta, **sem a chave do feed**.
3. O arquivo é conferido e gravado, e uma transação confere de novo a conexão, a oferta e o vínculo. Se algo mudou, o arquivo é apagado.
4. Quando nenhuma foto está `pending` e ao menos uma foi copiada, `offers.photos_ready_at` é preenchido, e a oferta passa na regra de visibilidade.
5. No ciclo seguinte à retirada, o worker apaga os arquivos das fotos sem vínculo e, depois, a linha.

Na entrega, a consulta da página traz as fotos `copied`, `src/views/photos.ts` monta `url`, `variants` e `srcset`, e o `web` serve o arquivo em `GET /fotos/<uuid>-<largura>.jpg` (`src/routes/public/photos.ts`), com cache `immutable` e sem consultar o banco. As páginas nunca citam a foto no site do corretor, e a CSP (`img-src 'self' data:`) não a deixaria carregar.

| Situação | Oferta |
| --- | --- |
| Sem foto, ou só fotos sem versão reduzida (`variants` ausente, feed 2.0) | Aparece na hora, "sem foto" |
| Estreia, com foto `pending` | Oculta |
| Uma foto falhou 4 vezes, e outra foi copiada | Aparece sem a que falhou |
| Todas falharam | Oculta, com aviso no painel, até uma ser copiada |
| Já publicada, e muda o preço | Continua no ar, sem baixar nada |
| Já publicada, e ganha foto (inclusive a primeira) | Continua no ar |
| Já publicada, e troca todas as fotos | Oculta até a primeira nova ser copiada |
| Limite de disco atingido | As publicadas continuam; as novas com foto esperam |

| Falha | O que espera |
| --- | --- |
| Da foto: `4xx`, tipo, tamanho, dimensões, redirecionamento, endereço recusado | Só a foto: 1, 5 e 15 minutos; na quarta, desiste até a próxima passada completa |
| Do site: rede, prazo, `429`, `5xx` | Todas as fotos do site: 1 minuto, dobrando até 1 hora, ou o `Retry-After` |
| Falta de espaço, erro ao gravar ou encerramento do worker | Nada: não conta tentativa. Se a subpasta da foto não aceita gravação, a foto espera 15 minutos |

**Conferência** *(#81)*: ao iniciar e a cada 24 h, o worker apaga o arquivo sem linha (ou a sobra de gravação) com mais de 1 hora, e devolve à fila a foto `copied` sem arquivo. A oferta que ficou sem nenhuma foto é ocultada até a nova cópia; se só uma versão sumiu, a foto continua no ar. Ela corre fora do ciclo, uma subpasta por vez.

Para acompanhar, veja **Fotos** no detalhe do site no painel: as contagens, as ofertas à espera e o motivo de cada foto não copiada. O espaço ocupado aparece ali e, no total, no início do painel, com a última conferência. Para o operador, há o [guia das fotos](../../docs/operacao/fotos.md).

**Faça:** identifique a foto pelo endereço dela no feed; leia os endereços do payload na hora do download; trave a conexão do site antes de mexer em `offer_photos`; retire ofertas só por `retireOffers`, que solta as fotos junto; acesse os arquivos só pela interface `PhotoStorage`; apague arquivo só no worker, depois da transação.
**Não faça:** baixar a original; mandar `Authorization` num pedido de foto; baixar foto de conexão `pending` ou `suspended`; confiar no `Content-Type` ou nas dimensões do feed sem conferir o arquivo; gravar o endereço da foto na tabela, no histórico ou no log; escrever `photos_ready_at` fora de `src/photos/`; apagar arquivo dentro de uma transação; montar caminho dentro de `MEDIA_DIR` por conta própria; consultar o banco na rota `/fotos`.

### Conexão dos sites *(#33; status e moderação: #34)*

Os sites se conectam pelo **protocolo de marketplace v1** da Imobiliária Aberta ([ADR-008](../../docs/adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)), na versão v0.11.0 ou superior ([ADR-011](../../docs/adr/adr-011-copia-local-das-fotos.md); a v0.10.0 ainda conecta, sem as fotos). A busca por agentes de IA pede a v0.12.0 no site ([ADR-015](../../docs/adr/adr-015-busca-por-agentes-de-ia.md)). A vitrine é cliente OAuth público; o operador **não cadastra** sites nem cola chaves, a não ser os dos [próprios adaptadores](#adaptadores-de-outros-formatos-39).

| Quem | Faz |
| --- | --- |
| Corretor | Abre `/conectar` (ou chega por `connect_uri?site=` do painel da instalação), aceita o termo, consente **na instalação** |
| Vitrine | Publica `/oauth/client.json` e `/.well-known/imobiliaria-aberta`, recebe o retorno em `/conectar/retorno`, troca o código pela chave, responde `/api/conexoes/status` e recebe o aviso de mudança em `/api/conexoes/avisos` |
| Operador | Aprova, recusa, suspende, reativa, encerra e (admin) remove, no painel |

#### Termo de adesão *(#82)*

O termo que o corretor aceita em `/conectar` é editado e publicado pelo admin em `/painel/termo` ([ADR-012](../../docs/adr/adr-012-termo-de-adesao-no-painel.md)). As regras normativas estão em `adhesion_terms` do [blueprint de backend](../blueprint/blueprint-backend.yaml).

| Arquivo em `src/terms/` | O que faz |
| --- | --- |
| `store.ts` | `loadEditable`, `saveDraft` e `publishDraft`; `listTermsVersions` e `getTermsVersion`; `CurrentTerms`, o termo em vigor |
| `markdown.ts` | `renderTermsHtml` (Markdown restrito para HTML escapado) e `findPlaceholders` (campos do modelo por preencher) |
| `model.ts` | O modelo de `docs/modelos/`, ponto de partida do primeiro rascunho |

1. O admin edita o rascunho. O termo em vigor não muda.
2. Na tela de revisão, vê a prévia, confirma a revisão e publica. Nasce uma versão nova, com a data do dia.
3. O `/conectar` seguinte já pede o aceite dela. Um formulário aberto antes recebe "O termo de adesão mudou".
4. Quem já conectou continua com a versão que aceitou, e o detalhe do site leva ao texto dela.

**Faça:** use `CurrentTerms.read()` onde a versão decide alguma coisa, e `latest` só para montar links; mostre o texto só por `renderTermsHtml`; devolva o texto digitado quando recusar a gravação.
**Não faça:** alterar ou apagar uma linha de `adhesion_terms`; guardar o HTML no banco; voltar para o termo do tema quando o banco falhar; pôr o texto do termo na auditoria ou no log.

#### Estados da conexão

| Estado | Chave | Lida | Ofertas |
| --- | --- | --- | --- |
| `pending` | vale | sim | guardadas, não exibidas |
| `approved` | vale | sim | exibidas |
| `suspended` | vale | sim | guardadas, não exibidas |
| `rejected` | revogada | não | retiradas |
| `ended` | revogada | não | retiradas |

`CONNECTION_APPROVAL=manual` (padrão) grava `pending`; `auto` grava `approved`. Reconectar uma conexão `rejected` volta sempre para `pending`.

**Faça:**

- leia o `feed_endpoint` guardado dos metadados da instalação e exija os endpoints na origem do `issuer`;
- guarde a chave cifrada e o `connection_token` só como SHA-256, e compare em tempo constante;
- passe **toda** chamada à instalação (metadados, troca do código, revogação) pelo `safe_fetch`, inclusive as da biblioteca (`customFetch`);
- use página de passagem (`Refresh` e link) para ir à instalação e para o retorno, não `302` (a CSP tem `form-action 'self'`);
- confira `state` e `iss`, descarte o pedido no retorno e responda com `no-store` e `no-referrer`;
- trate o `401` do feed como fim da conexão.

**Não faça:** montar o endereço do feed; buscar a instalação no `GET /conectar`; guardar a chave em claro ou o `connection_token` cifrado; seguir redirecionamento; mostrar a chave ou o token na tela, no log ou na resposta; criar rota de cadastro de chave.

#### Modo local: sites por `http` *(#103)*

`FEED_ALLOW_PRIVATE=true` liga o **modo local** ([ADR-010](../../docs/adr/adr-010-sites-locais-por-http.md)), para avaliar a vitrine na própria máquina. Ele libera endereços privados e o `http` de sites em `localhost`, `127.0.0.1`, `*.localhost` e `*.test`. A aplicação não inicia com ele e uma `PUBLIC_URL` pública.

**Faça:**

- confira todo endereço que vem de um site com `parseSiteUrl` ou `acceptsSiteScheme`, de `src/net/site-url.ts`;
- receba o modo como parâmetro (`localMode`), desligado por padrão, e passe o `config.feedAllowPrivate` até o ponto de uso;
- num ponto novo, acrescente a recusa a `test/local-mode.test.ts`: `http` local com o modo desligado e `http` de outro host com o modo ligado.

**Não faça:** comparar `protocol` com `"https:"` por conta própria; ler a variável de ambiente fora de `src/config.ts`; liberar imagem de outra origem na CSP (as fotos são servidas pela vitrine, também no modo local).

#### Onde está no código

| Arquivo | O que faz |
| --- | --- |
| `src/net/site-url.ts` | Regra única do esquema dos endereços de site |
| `src/connections/documents.ts` | `/oauth/client.json`, `/.well-known/imobiliaria-aberta` e a disponibilidade (política no `theme.json` e termo publicado no painel ou no tema) |
| `src/connections/installation.ts` | Busca e confere os metadados da instalação; classifica a recusa (`no_metadata`, `incompatible_protocol`, `outdated_feed`, `invalid_metadata`, `unreachable`) |
| `src/connections/oauth.ts` | `openid-client` em modo oauth2: pedido de autorização, troca do código (com o `connection_token`), `revokeKey` e `revokeKeyAtOrigin` (usada por `src/sites/revocation.ts`) |
| `src/connections/flow.ts` | Início (`startConnection`) e retorno (`completeConnection`), sem HTTP |
| `src/connections/requests.ts` e `store.ts` | Pedidos de conexão (cookie de uso único, 10 minutos) e gravação da conexão com as regras de reconexão |
| `src/connections/messages.ts` | Textos ao corretor: motivo e o que fazer |
| `src/connections/status.ts` | Token do `Authorization`, busca da conexão pelo hash com `timingSafeEqual`, status informado à instalação e limite por token |
| `src/connections/change-notice.ts` | Corpo do aviso de mudança no esquema `change-notice-v1` |
| `src/routes/public/connections.ts` | HTTP: cookie, `Origin`, limites, página de passagem e renderização |
| `src/routes/public/connection-status.ts` | HTTP de `GET /api/conexoes/status`: `401` único, `no-store` e limite por IP |
| `src/routes/public/connection-notices.ts` | HTTP de `POST /api/conexoes/avisos`: limites, `401`, `400`, `413` e enfileiramento |
| `src/sites/states.ts` | Estados lidos (`READABLE_STATUSES`), fechados (`CLOSED_STATUSES`), `offersVisible` (só `approved`), rótulos e textos padrão do status |
| `src/sites/moderation.ts` | Ações do operador (transições, ler agora, remover) e consultas do painel |
| `src/sites/revocation.ts` | Revogação na instalação ao recusar ou encerrar e as retentativas do worker |
| `src/routes/panel/sites.ts` | Telas `/painel/sites`, detalhe, ações e confirmação de remoção |

#### Adaptadores de outros formatos *(#39)*

Um corretor que não usa a Imobiliária Aberta entra por um **adaptador**, um serviço fora do processo que serve o feed v2 ([ADR-017](../../docs/adr/adr-017-adaptadores-de-outros-formatos.md)). As regras normativas estão em `adapters` do [blueprint de backend](../blueprint/blueprint-backend.yaml).

| Onde | O que faz |
| --- | --- |
| `src/sites/adapters.ts` | `addAdapter` e `updateAdapter` |
| `src/routes/panel/adapters.ts` | As telas, só com `sites:adapters` |
| `src/net/safe-fetch.ts` | `onlyOrigins`: o cliente que só fala com `ADAPTER_ORIGINS` |
| `adapters/vrsync/` | O adaptador de referência, com dependências próprias |

| | `oauth` | `adapter` |
| --- | --- | --- |
| Quem cria | O corretor, em `/conectar` | O admin, no painel |
| Autorização | Consentimento no site | Declarada por quem cadastra |
| Cliente HTTP | O dos sites | O dos adaptadores |
| Aviso, status e revogação | Sim | Não |
| Agentes de IA | Com a marca | Nunca |

**Faça:** use `kind` só onde a tabela acima muda; passe `adapterFetch` junto do `safeFetch` a quem lê feeds ou fotos; trate a conexão do adaptador como qualquer outra no resto.
**Não faça:** pôr código de um formato em `src/`; importar `src/` num adaptador; usar o cliente dos adaptadores para uma conexão `oauth`; aceitar no painel uma origem fora de `ADAPTER_ORIGINS`; supor que `connection_token_hash` ou `revocation_endpoint` estão preenchidos.

#### Status da conexão *(#34)*

`GET /api/conexoes/status` responde `{status, updated_at, message}` no esquema `connection-status-v1`, com `no-store`. `updated_at` é o `status_changed_at`; `message` é a do operador, inteira, ou o texto padrão do estado. Na conexão aprovada, o texto padrão diz também quantas ofertas não aparecem por causa do município (`approvedMessage`, [ADR-013](../../docs/adr/adr-013-publicacao-por-municipio.md)). Não há `action_url`. Token ausente, fora do formato (43 caracteres base64url) ou desconhecido responde o mesmo `401`. Limites: 120 pedidos por IP e 20 por token por minuto. A rota só lê: não muda a conexão nem grava auditoria.

#### Moderação no painel *(#34)*

| Ação | Permissão | De | Para | Efeito |
| --- | --- | --- | --- | --- |
| Aprovar | `sites:approve` | `pending` | `approved` | As ofertas passam a aparecer (no modo `released`, só as dos municípios liberados) |
| Recusar | `sites:approve` | `pending` | `rejected` | Para a leitura e revoga a chave |
| Suspender | `sites:suspend` | `approved` | `suspended` | Esconde as ofertas; a chave segue valendo |
| Reativar | `sites:suspend` | `suspended` | `approved` | Agenda leitura imediata e limpa as esperas do feed e das fotos |
| Encerrar | `sites:end` | ativo | `ended` | Para a leitura e revoga a chave |
| Ler agora | `sites:read_now` | ativo | — | Agenda `next_read_at` e limpa as esperas do feed e das fotos; recusa se a concessão está em vigor |
| Remover | `sites:delete` | `rejected` ou `ended` | — | Apaga o registro, com confirmação e sem revogação pendente |

- A ação trava a linha, confere o estado e audita na **mesma transação**. Estado errado responde `409`.
- **A revogação fica fora da transação.** Recusar e encerrar gravam o estado e `revocation_pending` e só depois chamam a instalação. Se ela não responder, a chave cifrada fica guardada para o worker tentar de novo (1 min, 5 min, 30 min, 2 h e 12 h depois da mudança), começando tentativas por até 30 s em cada ciclo para não atrasar o batimento do worker. Na sexta falha, a vitrine apaga a chave e audita `site.revocation_failed`, e o painel pede ao operador que avise o corretor.
- A tentativa é reivindicada pelo número de tentativas (`UPDATE` condicional) e conclui só com a mesma `key_version`: painel e worker não revogam duas vezes, e uma reconexão no meio não perde a chave nova.
- Recusar e encerrar retiram todas as ofertas do site como marcadores na transação de `changeStatus` (#44), e a auditoria registra `offersRemoved`. Suspender só esconde.
- **Faça:** use `isReadable`, `VISIBLE_STATUSES`, `offersVisible` e `CLOSED_STATUSES` de `src/sites/states.ts` na fila e na visibilidade.
- **Não faça:** chamar a instalação dentro de uma transação; apagar a chave cifrada antes de a revogação terminar ou desistir; mudar `site_connections.status` fora de `src/sites/` e de `src/connections/store.ts`.

Os erros da biblioteca carregam o corpo da resposta e os parâmetros do retorno (inclusive o `code`). Por isso `oauth.ts` os converte em `ExchangeError` e `RevocationError`, só com o tipo e o código OAuth, e nada de fora desse módulo registra o erro original.

---

## 5. Municípios *(planned; resolução: #44)*

Resolva `city_code` pela tabela do IBGE ([ADR-005](../../docs/adr/adr-005-municipios-pela-tabela-do-ibge.md)) com o `CityResolver` de `src/places/resolve.ts`: primeiro o `cityCode`, depois o nome com a UF, e por fim o nome sem UF, aceito só se for único no país. Se nada resolver, grave `null` e registre um aviso no resumo da leitura em `last_error` e no histórico do site (`site_reads`). Exiba o nome e a UF da tabela.

### Publicação por município *(#131 e #132)*

O operador escolhe entre mostrar as ofertas de todos os municípios (`all`, o padrão) ou só as dos liberados (`released`). O porquê está no [ADR-013](../../docs/adr/adr-013-publicacao-por-municipio.md), e as regras normativas, em `city_publication` do [blueprint de backend](../blueprint/blueprint-backend.yaml).

| Onde | O que faz |
| --- | --- |
| `src/cities/publication.ts` | `loadPublication`, `releaseCity`, `closeCity`, `changePublicationMode` e `changePublicationThreshold` |
| `src/cities/counts.ts` | `countByCity`, a contagem por município (painel e [API de leitura](#api-de-leitura-128)), `countBySite`, a mesma contagem aberta por site, e `thresholdLevel`, a comparação com o limite |
| `src/routes/panel/cities.ts` | Tela `/painel/municipios`, com as confirmações, só com `cities:manage` |
| `src/views/panel-cities.ts` | Modelos de visão da tela e das confirmações |
| `src/offers/visibility.ts` | `cityPublishedCondition`, a parte do município na regra de visibilidade, e `offerReadyCondition`, o resto dela |
| `src/offers/cache.ts` | `OfferCache`: listas em memória do `web`, refeitas quando a validade acaba ou a revisão da publicação muda |

- As funções travam, gravam e auditam numa transação. Elas devolvem `false` quando não havia nada a mudar e lançam `PublicationError` quando o pedido é inválido.
- Fechar um município só esconde: as ofertas e as fotos continuam guardadas.
- A contagem separa o guardado (`stored`), o pronto para aparecer com o município aberto (`ready`), o que aparece agora (`visible`) e o guardado sem aparecer (`hidden`).
- O destaque usa `ready`: "atingiu o limite" pede os dois números; "perto do limite", pelo menos 75% dos dois, arredondado para baixo. Sempre com texto, nunca só com cor.
- Liberar, fechar e mudar o modo têm uma página de confirmação (`GET`) antes do `POST`. O limite é salvo direto.

**Faça:** confira `cities:manage` em quem chama; guarde em memória uma lista de ofertas só com `OfferCache`; conte ofertas por município só com `countByCity` ou `countBySite`.
**Não faça:** escrever em `offer_publication` ou `released_cities` fora de `src/cities/`, porque a revisão não sobe e as listas ficam velhas; tratar `MARKETPLACE_REGION_*` como filtro.

---

## 6. Páginas públicas *(oferta #7, busca #6, SEO #8)*

### Regra de visibilidade

Toda consulta pública usa **a mesma** função de visibilidade de `src/offers/visibility.ts` (`visibleOfferCondition`, ou `visibleOffers` para começar a consulta). Ela confere a oferta ativa, a conexão `approved` (#44), o site parado (#5), a disponibilidade confirmada há pouco (#6), as fotos prontas (#119, [ADR-011](../../docs/adr/adr-011-copia-local-das-fotos.md)) e o município publicado (#131, [ADR-013](../../docs/adr/adr-013-publicacao-por-municipio.md)). Passe `{ staleAfterMs: config.retention.siteStaleAfterMs, availabilityMaxAgeMs: config.availabilityMaxAgeMs }` (e `now`, nos testes); sem isso, valem 72 h e 30 dias contra o `now()` do banco:

```text
offer.status = active
AND site_connection.status = approved
AND site_connection.last_success_at > agora - SITE_STALE_AFTER
AND coalesce(availability_checked_at, published_at) > agora - AVAILABILITY_MAX_AGE
AND photos_ready_at preenchido
AND (offer_publication.mode = all OR city_code em released_cities)
```

Num teste que só precisa da oferta no ar, chame `markPhotosCopied` (`test/helpers/photos.ts`) depois da leitura.

**Não faça:** filtros de visibilidade escritos à mão numa rota. Se precisar de outra condição, acrescente-a à função e aos testes.

### Rotas e respostas ([ADR-004](../../docs/adr/adr-004-urls-canonica-e-indexacao.md))

| Rota | Resposta |
| --- | --- |
| `/<uf>/<municipio>[/<tipo>]` | `200` com ofertas visíveis, ou `404` sem oferta |
| `/busca?…` | `200` com `noindex, follow`; com `q` e a busca textual desligada, `301` para a mesma busca sem `q` (vale também nas páginas por município) |
| `/imovel/<slug>` | `200` se visível, `301` se o slug mudou, `404` se ativa mas oculta ou inexistente, `410` se for marcador |

- **Canônica da oferta** = `url` da oferta no site do corretor. O sitemap **não lista ofertas**.
- **SEO** (`src/seo/`): toda página monta o `<head>` por `buildPageView(context, título, descrição, seo)`, com description, canônica, Open Graph e (na oferta) JSON-LD `RealEstateListing`. Página nova precisa de descrição própria; sem `seo`, a canônica é `PUBLIC_URL` + o caminho. Busca, filtros, `q` e páginas depois da primeira levam `noindex, follow` e canônica na página limpa; 404, 410 e retornos de fluxo, `noindex` sem canônica.
- **`/sitemap.xml`** lista início, municípios e município + tipo com oferta visível (cache de 60 s; vira índice com `/sitemap-N.xml` acima de 50 mil URLs). **`/robots.txt`** bloqueia `/painel` e aponta o sitemap; `ROBOTS_DISALLOW_ALL=true` bloqueia tudo.
- **Contato** = `whatsappUrl` do responsável (ou do anunciante) e `listingUrl`. Nunca um número, formulário ou página da vitrine.
- **Localização** nunca mais precisa que `location.precision`.

### Busca (`src/search/`, #6)

1. A rota lê a query com `parseSearchRequest` (valor inválido some, sem erro) e escolhe a ordenação: relevância com texto, senão atualização. No formulário, a ordem padrão vai com valor vazio, para um texto digitado numa página sem texto cair na relevância.
2. `searchOffers` monta a consulta a partir de `visibleOfferCondition` e acrescenta os filtros (inclusive o mínimo de quartos, pela coluna `bedrooms`, que deixa de fora a oferta sem a informação, #86), o texto e o cursor (keyset em linha, `(chave, id) < (…)`). Para ir à página anterior ele inverte a comparação e a ordem e vira as linhas de volta.
3. O cartão é montado de colunas extraídas do payload no banco (`jsonb_build_object` e `->`), nunca do payload inteiro.
4. Sem resultado na primeira página, `suggestOffers` busca por trigramas, com os mesmos filtros e a mesma visibilidade.
5. Uma ordenação nova entra em `sortSpec` (`src/search/query.ts`) com o formato do cursor em `KEY_SHAPES` (`src/search/params.ts`) e um teste de ida e volta em `test/search.test.ts`.

**Não faça:** `OFFSET` (só a busca por agentes usa, e para na 50ª oferta); uma consulta pública que não parta de `visibleOfferCondition`; interpolar texto do visitante em SQL (use parâmetros); aceitar na URL um valor que o schema não validou.

### Busca por agentes de IA *(marca, capacidade e regra: #133; avisos e painel: #134; servidor: #88; cards: #91)*

A vitrine responde a agentes de IA em `POST /mcp`, com a ferramenta `search_offers` ([ADR-015](../../docs/adr/adr-015-busca-por-agentes-de-ia.md)). O formato do pedido e da resposta é o do [contrato da busca](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.12.0/docs/api/marketplace/agent-search/README.md) da Imobiliária Aberta: leia-o antes de codificar. As regras da vitrine estão em `agent_search` e `agent_visibility` do [blueprint](../blueprint/blueprint-backend.yaml).

1. **Ligar:** `AGENT_SEARCH_ENABLED=true` declara `agents.search` no documento do cliente e abre a rota. Desligada, o padrão, o documento, `/conectar`, o status e o painel não mudam, e a rota nem é registrada. Sem a política no tema e um termo em vigor (do painel ou do tema), `/mcp` responde `404`, e o log diz o que falta. Publicar o termo no painel abre a busca sem reiniciar: confira a disponibilidade com `agentSearch()` a cada uso, nunca uma vez só na inicialização.
2. **Selecionar:** toda consulta parte de `agentOfferCondition` (`src/offers/visibility.ts`), a regra única, construída sobre `visibleOfferCondition` e com os mesmos parâmetros, sobre `offers` junto com `site_connections`:

```text
regra das páginas públicas
AND share_with_agents
AND confirmed_at >= agora - 24 h
AND o site é https e a url do anúncio está na origem dele (www. conta como outra origem)
AND a url cabe no schema da resposta (https:// em minúsculas, sem espaços, até 2.000 caracteres)
```

3. **Responder:** monte cada campo à mão, a partir do `payload`. `site` é a `base_url` da conexão, `readAt` é o `confirmed_at` e `photo` é a cópia da vitrine. O bairro nunca passa de `location.precision`, e o filtro de localidade segue a mesma regra.
4. **Dizer o estado certo:** falha do banco é `unavailable`, nunca `empty`. Um site que autorizou agentes e está sem leitura completa há mais de 24 horas (ou `SITE_STALE_AFTER`, se menor), ou desde a última autorização, torna a resposta `partial`. Quem autorizou está em `site_connections.agents_authorized`.
5. **Conferir:** as respostas passam nos schemas publicados, guardados em `test/fixtures/marketplace-v1/agent-search/` (`test/agent-search.test.ts`).
6. **Publicar** *(#92)*: o operador publica o próprio plugin ([guia](../../docs/operacao/publicar-plugin.md), modelos em `docs/modelos/plugin/`). O desafio de domínio sai de `OPENAI_APPS_CHALLENGE_TOKEN` (`src/routes/public/domain-challenge.ts`), e o `assistant_uri`, de `AGENT_SEARCH_ASSISTANT_URI`, só com a busca ligada. Ao mudar a ferramenta, confira os modelos e o guia.

| Arquivo | O que faz |
| --- | --- |
| `src/agents/contract.ts` | A ferramenta, os schemas e as instruções do contrato 1.0, iguais ao `tool-v1.json` (há teste), e a conferência dos argumentos, sem converter tipos |
| `src/agents/search.ts` | `searchForAgents`: filtros, município ambíguo, cobertura, prazo de 5 s e a resposta campo a campo. Nunca lança: a falha vira `unavailable` |
| `src/agents/mcp.ts` | `handleMcp`: JSON-RPC e as duas gerações do protocolo, sem conhecer o Fastify |
| `src/routes/public/agents.ts` | HTTP de `/mcp`: limites, `Origin`, `405`, `413`, `415`, `no-store` e o log |
| `src/agents/cards.ts` | O recurso dos cards e o `_meta` que o liga à ferramenta ([ADR-016](../../docs/adr/adr-016-cards-das-ofertas-na-conversa.md)) |
| `templates/agent/offer-cards.html` | O componente: um HTML com estilo e script, que fala MCP Apps por `postMessage` |

| Situação | Resposta |
| --- | --- |
| Mais de 120 pedidos por minuto do IP, de qualquer método | `429` com `Retry-After` |
| `Origin` diferente de `PUBLIC_URL` | `403` |
| Método HTTP que não é `POST` | `405` |
| Corpo acima de 16 KiB, ou que não é `application/json` | `413` ou `415` |
| Corpo que não é um pedido JSON-RPC, versão desconhecida ou cabeçalho que não bate com o corpo | `400` com erro JSON-RPC |
| Mais de `AGENT_SEARCH_HOURLY_LIMIT` chamadas da ferramenta na hora, de todos somados | `429` com `Retry-After` |
| Argumento fora do schema | `200`, `isError: true` e um texto com o que cada filtro aceita |
| Falta finalidade, tipo e localidade, ou o município existe em mais de uma UF | `200`, `isError: true` e `needs_refinement` |

**Cards na conversa** *(#91)*: o componente só desenha o `structuredContent`; a regra do que sai continua toda no servidor.

**Faça:** teste o componente em `test/offer-cards.test.ts`, que roda o script contra um host simulado; confira layout e teclado num navegador quando mudar o desenho; suba o `uri` do recurso numa mudança que quebre.
**Não faça:** `innerHTML` ou outro caminho que interprete o texto do anúncio; mostrar o que a resposta não traz (zero no lugar de `null`, foto genérica); carregar script, fonte ou imagem de fora da vitrine; acrescentar campo à resposta para o card.

Para conferir à mão com o MCP Inspector, com a busca ligada: `npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http --protocol-era modern --method tools/list` (e `--protocol-era legacy` para as versões anteriores).

**Faça:** reaproveite os limites em memória que já existem (`@fastify/rate-limit` e a janela de `src/connections/status.ts`); responda `429` com erro JSON-RPC.
**Não faça:** mudar a ferramenta ou um schema sem uma versão nova do contrato; registrar o erro do banco (só o código dele); chamar um site para responder a uma pergunta; guardar resultado em cache; registrar os filtros ou o `_meta`; procurar a localidade no título ou em `search_vector`; dizer na `message` qual site falta ou que há ofertas escondidas; acrescentar um campo que o contrato não tem.

**O que corretor e operador veem** *(#134)*, só com a busca ligada e disponível:

| Onde | O quê |
| --- | --- |
| `GET /api/conexoes/status` | Sem mensagem do operador, a conexão `approved` ou `pending` com `agents_authorized = false` recebe a orientação: autorizar de novo e, se continuar, atualizar para a 0.12.0 (`AGENT_AUTHORIZATION_HINT`, `src/sites/states.ts`) |
| `/conectar` | Aviso de que as ofertas liberadas podem aparecer em agentes de IA (`connect.agentSearch`, API do tema 1.9) |
| Painel, lista e detalhe do site | "Na busca" quando ao menos uma oferta passa na regra única (`countAgentOffersBySite`); senão, o motivo (`agentSearchView`) |

**Não faça:** decidir "está na busca" pelo estado do site; a contagem vem da regra única.

### Modelos de visão

Cada página monta um modelo de visão tipado em `src/views/`, com os campos do [catálogo do blueprint de tema](../blueprint/blueprint-tema.yaml). Esse catálogo é a **API do tema** ([ADR-006](../../docs/adr/adr-006-contrato-do-tema.md)): acrescentar um campo sobe o MINOR da API, e remover ou renomear sobe o MAJOR e exige versão maior da vitrine. Atualize o catálogo no mesmo PR.

**Não faça:** passar o `payload`, a config ou uma linha do banco direto para o template; montar HTML em string fora dos campos `*Html` gerados pelo `src/seo/` e pelo `src/terms/markdown.ts`.

---

## 7. Painel: autenticação, papéis e auditoria *(#4, modo `local`; #32, modo `oidc`)*

### Nova rota do painel

1. Registre a rota num plugin de `src/routes/panel/` e registre o plugin em `src/routes/panel/index.ts` (ele traz o `formbody` e o limite por IP). Use o `PanelContext` para o banco, o motor e o CSRF.
2. Declare **um** acesso em `config`:
   - `{ permission: "sites:approve" }`: sessão e a permissão no papel (o caso normal);
   - `{ authenticated: true }`: só a sessão, para telas de qualquer conta (o início do painel e sair);
   - `{ public: true }`: sem sessão. Só entrar, código, ativar e a ida e volta do provedor (modo `oidc`). A rota pública confere o próprio vínculo de CSRF.
3. Formulário: inclua `<input type="hidden" name="_csrf" value="{{ shell.csrf }}">`. A rota só aceita `POST` para mudar estado. O hook confere o `Origin` e o token antes do handler.
4. Grave a ação com `recordAudit(tx, ...)` na mesma transação, sem segredos, com o identificador em `AUDIT_ACTIONS` (`src/audit/log.ts`).
5. Teste: o papel com a permissão consegue, o papel sem ela recebe `403` e o visitante sem sessão recebe `303` para `/painel/entrar`. Acrescente a rota à lista do teste que percorre as rotas (`test/panel.test.ts`).

Quem decide é o hook da raiz (`src/authz/guard.ts`): ele vale para **toda** rota sob `/painel`, de qualquer plugin. Uma rota sem declaração, ou com mais de uma, é **negada por padrão** com `403`, aparece como erro no log e reprova o teste que percorre `panelRouteTable(app)`.

### Entrada, sessão e contas

- **Entrada em duas etapas:** a senha certa abre uma sessão `stage = totp`, que vale 5 minutos e não dá acesso. O código certo apaga essa sessão e cria outra (`active`). A mensagem de erro é sempre a mesma.
- **Espera por conta:** a partir de 5 falhas (senha ou código), 1 minuto, dobrando até 1 hora (`src/auth/throttle.ts`). Mais o limite por IP de 10 tentativas a cada 15 minutos, por rota.
- **Contas:** use as funções de `src/auth/accounts.ts`. Elas travam as contas admin ativas antes de bloquear, rebaixar ou redefinir, aplicam a regra do último admin e de "a si mesmo" e encerram as sessões. Não altere `accounts` direto numa rota.
- **Auditoria das falhas:** `actor_kind = anonymous`, com o IP e, se a conta existe, o alvo. Nunca grave o usuário digitado.
- **Templates do painel** ficam em `templates/panel/`, com o motor próprio (`src/views/panel-engine.ts`) e o CSS `/assets/painel.css`. Não fazem parte da API do tema: mudar um deles não sobe a versão da API.
- **Estrutura e visual do painel** (#62): identidade fixa (Figtree em `assets/fonts/`, cantos retos, azul `#1f5f8b`), seguindo a estrutura do painel do Imobiliária Aberta. O `layout.liquid` traz o menu lateral branco com os grupos Conexões, Publicação e Administração, o item ativo em azul claro e, no fim, "Ver a vitrine" e "Sair"; no celular o menu vai para o topo. Os itens do menu saem de `NAV` em `src/views/panel.ts` e só escondem o que o papel não pode: quem decide é o servidor. Telas sem sessão (entrar, ativar) não têm menu.
- **Datas do painel:** a tela mostra o tempo relativo (`timeView`, `partials/time.liquid`) com a data completa no horário de Brasília em `title` e o UTC em `datetime`. A **auditoria** e os detalhes continuam em UTC (`formatDate`). Selo de estado sempre com texto (`.badge-<estado>`), faixa âmbar (`.notice-warning`) para pendência de configuração.
- **CSS do painel:** sem estilo inline e sem JavaScript (a CSP bloqueia). Cor nova entra como token em `:root`, e o `test/panel-layout.test.ts` confere os pares de contraste (4,5:1 no texto, 3:1 no foco e nas bordas dos controles).

### Matriz ([ADR-002](../../docs/adr/adr-002-autenticacao-e-papeis-do-painel.md), permissões `sites:*` revistas pelo [ADR-008](../../docs/adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md), `terms:manage`, do [ADR-012](../../docs/adr/adr-012-termo-de-adesao-no-painel.md), `cities:manage`, do [ADR-013](../../docs/adr/adr-013-publicacao-por-municipio.md), `api_keys:manage`, do [ADR-014](../../docs/adr/adr-014-api-de-leitura.md), e `sites:adapters`, do [ADR-017](../../docs/adr/adr-017-adaptadores-de-outros-formatos.md))

| Permissão | `operator` | `admin` |
| --- | --- | --- |
| `sites:read`, `sites:approve`, `sites:suspend`, `sites:read_now`, `sites:end`, `cities:manage` | ✓ | ✓ |
| `sites:delete`, `sites:adapters`, `accounts:manage`, `audit:read`, `terms:manage`, `api_keys:manage` | | ✓ |

**Faça:** leia o papel do banco a cada requisição (vem junto com a sessão); esconda na tela o que o papel não pode fazer, mas confira sempre no servidor.
**Não faça:** guardar o papel no cookie; criar papel ou permissão sem ADR; permitir bloquear ou rebaixar o último admin ativo.

### Modo de autenticação: `local` ou `oidc` ([ADR-007](../../docs/adr/adr-007-autenticacao-local-ou-oidc.md))

O `AUTH_MODE` só muda **como** a pessoa entra e **de onde** vem o papel. Permissões, auditoria e sessão são as mesmas nos dois modos.

| | `local` (padrão) | `oidc` |
| --- | --- | --- |
| Entrada | Senha + TOTP | IdP (code flow + PKCE) + TOTP da vitrine (`OIDC_MFA=totp`, padrão) ou só o IdP (`OIDC_MFA=idp`) |
| Identidade | `username` | `oidc_issuer` + `oidc_subject`, nunca o e-mail |
| Papel | Painel | Painel, ou o claim de `OIDC_ROLE_CLAIM`, sincronizado a cada login |
| Conta nova | Admin cria, link de ativação | Sem claim: admin cria e o link vincula o IdP. Com claim: nasce no primeiro login com papel válido |
| Emergência | `reset-access` | `AUTH_MODE=local`, reiniciar, `reset-access` |

Onde mexer:

- **`src/auth/oidc-client.ts`** fala com o provedor e devolve a identidade **já conferida**, ou um `OidcError` com um código curto. Os erros do `openid-client` carregam tokens e respostas: não os deixe sair daqui nem os registre com `{ err }`. A conferência da assinatura do ID token depende do `enableNonRepudiationChecks`, que a biblioteca não liga sozinha.
- **`src/auth/oidc-login.ts`** decide a conta, o papel e a etapa da sessão, numa transação só. A recusa é um motivo (`OidcRefusal`), que vai para a auditoria; a tela mostra sempre a mesma mensagem.
- **`src/routes/panel/oidc.ts`** traz as rotas, registradas no lugar das locais quando `ctx.oidc` existe. Rota que muda com o modo usa `panelAccess(ctx)`: `local`, `oidc_link` (vínculo pelo link) ou `oidc_claim` (conta e papel do provedor). As funções de `src/auth/accounts.ts` recebem esse valor em `access`.
- **Cadastro do código:** sem TOTP, a sessão nasce em `totp_setup`, com o segredo cifrado na própria sessão. Ele só vai para a conta depois do primeiro código certo.
- **Testes:** `test/oidc.test.ts`, com o provedor simulado de `test/helpers/mock-idp.ts`. `IdpBehavior` troca claims, assinatura e erros de um retorno.

**Faça:** guarde `state`, `nonce` e o verificador PKCE no cookie HMAC `SameSite=Lax`; termine o retorno com uma página que navega para `/painel` (um `302` perde o cookie `SameSite=Strict`); trate a falta de papel no claim como recusa auditada.
**Não faça:** casar conta por e-mail; carregar script do IdP na página; aceitar um cabeçalho de proxy como identidade; deixar a rota de senha ativa no modo `oidc`; usar o nome de usuário do provedor para achar uma conta.

### API de leitura *(#128)*

Deixa os outros sistemas do operador lerem os números por município e os sites conectados. O porquê está no [ADR-014](../../docs/adr/adr-014-api-de-leitura.md), as regras normativas, em `read_api` do [blueprint de backend](../blueprint/blueprint-backend.yaml), e o contrato, no [OpenAPI](../../docs/api/leitura-v1.openapi.json).

| Onde | O que faz |
| --- | --- |
| `src/api/keys.ts` | Cria, revoga, lista e confere as chaves |
| `src/authz/api-guard.ts` | Hook da API: chave, limite por chave e escopo, antes dos dados |
| `src/api/cities.ts`, `src/api/connections.ts` | Os documentos, campo a campo |
| `src/api/page.ts` | `limit`, cursor e a versão do contrato |
| `src/routes/api/index.ts` | As rotas e o limite por IP |
| `src/routes/panel/api-keys.ts` | Tela `/painel/chaves-da-api`, só com `api_keys:manage` |

Para acrescentar um campo:

1. Confira se ele não está na lista do que nunca sai (ADR-014, item 6).
2. Acrescente-o ao OpenAPI, com exemplo fictício, e suba o MINOR em `API_VERSION` e em `info.version`.
3. Acrescente-o ao documento em `src/api/`. O teste do contrato reprova o campo que só existir num dos lados.

**Faça:** declare `config: { apiScope }` em toda rota nova; escolha as colunas uma a uma no `select`.
**Não faça:** espalhar (`...row`) uma linha do banco ou o `advertiser` na resposta; aceitar a chave na URL; guardar a chave em memória para poupar a consulta, porque a revogada continuaria valendo; entregar conteúdo de oferta.

---

## 8. Logs *(planned)*

- Use o logger do Fastify (pino). Os caminhos redigidos estão no blueprint (`logging`).
- Registre erros como `{ err }`: o serializador de `src/logger.ts` tira os parâmetros das consultas do Drizzle que falharam. Não ponha o erro do banco, a mensagem dele ou `params` em outro campo do log.
- Nas rotas públicas, registre o método, o padrão da rota, o status e a duração. Não registre o IP do visitante nem a query string.
- Em `/mcp` *(#88)*, a rota registra também o método do MCP, o `status`, a `coverage` e a quantidade de ofertas. Os filtros da busca vêm de uma conversa: não vão para o log em nenhum nível ([ADR-015](../../docs/adr/adr-015-busca-por-agentes-de-ia.md), item 7).
- Nunca registre chave, senha, código, token, cookie ou o corpo cru de uma resposta do feed.

---

## 9. Testes *(planned)*

- Rotas com `fastify.inject()`, sobre `buildApp()`.
- Feed simulado com o `MockAgent` do undici (`test/helpers/feed.ts`, sobre o fixture fictício `test/fixtures/feed-v2/feed.json`): campos desconhecidos, campos `null`, oferta acima do limite, `url` fora do domínio, `401`, `429`, `5xx` e página inválida. A passada por páginas fica em `test/feed-pages.test.ts`, e a busca por ids e os avisos, em `test/feed-notices.test.ts` (`mockLookup`): passe `sleep` nas dependências da leitura para adiantar o relógio do teste em vez de esperar. A rota do aviso e os avisos no painel ficam em `test/connection-notices.test.ts`. O fixture e os exemplos do OpenAPI do feed (`test/fixtures/marketplace-v1/marketplace-feed-v2.openapi.json`) passam no schema da resposta `200` e na validação da vitrine.
- Conexão contra uma instalação simulada que segue a especificação v1 (`test/helpers/mock-installation.ts`, sobre o `MockAgent`): fluxo completo, reconexão com troca de chave, `state` ou `iss` errados, `issuer` diferente da origem, endpoint fora da origem, `invalid_grant` e `access_denied`. Os documentos publicados passam nos JSON Schemas da especificação (`test/fixtures/marketplace-v1/`), e o teste do fluxo confere que a chave e o `connection_token` não aparecem no log, nas respostas nem no banco em claro.
- Cópia das fotos em `test/photo-copy.test.ts`, com JPEGs mínimos gerados na hora e o site simulado por `mockPhotos` (`test/helpers/photos.ts`).
- SSRF: IP literal privado e nome que resolve para IP privado (o `Agent` real com `resolve` simulado, que falha no `lookup` antes de conectar).
- PostgreSQL real para as consultas, a busca (ligada e desligada), a fila (dois workers simultâneos) e a visibilidade.
- TOTP com os vetores da RFC 6238.
- Renderização com campos `null`, e cada modelo de visão comparado ao catálogo do tema.
- Dados fictícios: domínios `example.com` ou `.test`, nomes e telefones inventados, chaves geradas no teste.

---

## 10. Checklist de segurança

Use este checklist em todo PR que toque **autenticação, painel, chaves do feed, leitura do feed, dados pessoais, renderização ou cabeçalhos HTTP**.

**Chaves e segredos**

- [ ] A chave do feed só é decifrada no momento da leitura, da revogação ou da troca, e não volta à tela, ao log nem à resposta HTTP (há teste).
- [ ] O `connection_token` é guardado só como SHA-256, comparado com `timingSafeEqual`, e não aparece em log, URL, tela nem resposta (há teste).
- [ ] Segredo novo é cifrado no formato `v1`, com AAD do dono, e entra no `reencrypt-keys`.
- [ ] Nenhuma chave derivada é reaproveitada para duas finalidades (HKDF com `info` própria).

**Leitura do feed (SSRF)**

- [ ] Toda chamada a um site passa pelo cliente de `src/net/`.
- [ ] Os testes cobrem: HTTP recusado, redirecionamento recusado, IP privado recusado (também por DNS), resposta acima do limite.
- [ ] As URLs que vêm do feed (oferta e fotos) são `https:`, e a da oferta está no domínio do site.
- [ ] O `http` só passa pela regra de `src/net/site-url.ts`, no modo local e em host local ([ADR-010](../../docs/adr/adr-010-sites-locais-por-http.md)). Todo ponto que confere um endereço de site tem teste da recusa fora do modo e de host que não é local.

**Adaptadores ([ADR-017](../../docs/adr/adr-017-adaptadores-de-outros-formatos.md))**

- [ ] O cliente dos adaptadores só fala com `ADAPTER_ORIGINS`, e só para conexões `adapter`. O cliente dos sites continua recusando `http` e endereço privado (há teste).
- [ ] A chave do adaptador não aparece na tela, no log nem na auditoria, inclusive no formulário recusado (há teste).
- [ ] As ofertas de um adaptador não passam em `agentOfferCondition` (há teste).
- [ ] O endereço interno do adaptador não chega a nenhuma página pública.

**Feed v2 e aviso de mudança ([ADR-009](../../docs/adr/adr-009-leitura-pelo-feed-v2.md), a partir da #75)**

- [ ] Uma passada ou uma busca por ids interrompida em qualquer ponto não retira ofertas (há teste).
- [ ] A rota do aviso confere o `connection_token` pelo hash em tempo constante, responde `401` sem distinguir o motivo e tem limite por conexão e por IP.
- [ ] O aviso só provoca pedidos ao feed: nenhum dado dele é publicado, e `connection.revoked` só encerra com `401`.
- [ ] O token, o corpo do aviso e o cursor não aparecem no log.

**Cópia das fotos ([ADR-011](../../docs/adr/adr-011-copia-local-das-fotos.md), a partir da #118)**

- [ ] O download passa pelo `safe_fetch`, sem a chave do feed, e só para conexão `approved`. Os testes cobrem redirecionamento, IP privado, tamanho, tipo e dimensões errados.
- [ ] O nome do arquivo vem de um uuid gerado pela vitrine, e nenhum caminho sai de `MEDIA_DIR` (há teste).
- [ ] A rota `/fotos` responde só `image/jpeg`, com `nosniff` e a CSP isolada dos estáticos.
- [ ] A foto sai com a oferta, inclusive se a retirada acontecer durante o download (há teste).
- [ ] O endereço da foto não aparece no histórico, no painel nem no log.

**Conexão dos sites ([ADR-008](../../docs/adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md))**

- [ ] A busca dos metadados, a troca do código e a revogação passam pelo `safe_fetch`, e os testes cobrem `http`, redirecionamento e IP privado (também por DNS).
- [ ] O `issuer` é idêntico à origem e os endpoints estão na origem dele; `state` e `iss` são conferidos e o pedido é descartado no retorno.
- [ ] O `POST /conectar` confere `Origin`, tem limite por IP e teto de pedidos abertos; o `GET` não busca nem grava.
- [ ] Só uma conexão `approved` exibe ofertas, e, no modo `released`, só as de município liberado; `rejected` e `ended` revogam a chave e retiram as ofertas.
- [ ] O endpoint de status é só leitura, tem limite e responde `401` a token desconhecido sem distinguir os casos.
- [ ] Recusar e encerrar chamam a revogação fora da transação, mantêm a chave cifrada só enquanto a revogação está pendente e auditam o resultado.

**Busca por agentes de IA ([ADR-015](../../docs/adr/adr-015-busca-por-agentes-de-ia.md), a partir da #133)**

- [ ] Todo caminho até um agente usa a regra única de `agent_visibility`. Os testes cobrem a marca ausente, `false`, leitura com mais de 24 horas, site suspenso e `401`.
- [ ] Com `AGENT_SEARCH_ENABLED=false`, o documento do cliente não muda e `/mcp` responde `404` (há teste).
- [ ] A resposta é montada campo a campo: nenhuma chave, id interno, contato, descrição, situação da conexão ou pista de oferta escondida (há teste).
- [ ] Os limites por IP e total respondem `429`, e um `Origin` de fora, `403`.
- [ ] Os filtros, o corpo, o IP e o `_meta` não aparecem no log, inclusive em `debug` e nos erros (há teste).

**Painel**

- [ ] A rota declara `permission`, e há teste para o papel sem permissão.
- [ ] O `POST` confere `Origin` e o token de CSRF. Nenhum `GET` muda estado.
- [ ] A ação sensível entra na auditoria sem segredo.
- [ ] A entrada e a ativação respeitam o limite por IP e a espera por conta, com mensagem de erro única.
- [ ] A mudança de senha, de papel ou de acesso encerra as sessões da conta.
- [ ] Modo `oidc`: `state`, `nonce`, PKCE, emissor e público validados; conta por emissor + `sub`; `sub` sem vínculo e claim sem papel são recusados; nenhum token nem segredo do cliente no log.

**API de leitura ([ADR-014](../../docs/adr/adr-014-api-de-leitura.md))**

- [ ] A rota declara `apiScope`, e há teste de `401`, `403` e chave revogada.
- [ ] A chave só é conferida pelo hash, não aparece em log, auditoria nem tela além da que a criou (há teste).
- [ ] Nenhum campo da lista "nunca sai" aparece na resposta, e a resposta passa no OpenAPI com os objetos fechados (há teste).

**Dados pessoais ([ADR-003](../../docs/adr/adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md))**

- [ ] A oferta retirada vira marcador sem payload na mesma transação.
- [ ] O dado novo guardado tem prazo de retenção e entra na limpeza.
- [ ] O log não ganhou IP de visitante, query string nem dado do responsável.

**Renderização**

- [ ] O template recebe só o modelo de visão. `raw` aparece só em campos `*Html` gerados pela vitrine.
- [ ] O texto do termo de adesão só vira HTML por `renderTermsHtml`, e há teste com HTML, atributos e esquemas de link perigosos.
- [ ] Nenhum script ou estilo inline (a CSP bloqueia).
- [ ] Os links de contato vêm prontos do modelo de visão e levam ao corretor.

**Erros**

- [ ] As respostas de erro não mostram stack, SQL, caminho do servidor nem resposta crua do feed.
