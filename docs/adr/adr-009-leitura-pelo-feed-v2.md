# ADR-009 — Leitura dos sites pelo feed v2

- **Status:** Aceito
- **Data:** 2026-12-12
- **Deciders:** angelojrp (dono do produto), no fato de que não há vitrine em produção e no escopo do épico [#73](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/73). As escolhas técnicas (intervalos, tamanho da página, limites, concessão única por site, espaçamento dos pedidos, fila de avisos e registro) foram propostas pelo agente na issue [#74](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/74) e ficam para confirmação na revisão do PR
- **Escopo:** backend
- **Relacionado:** [ADR-001](adr-001-hospedagem-e-stack.md) (itens 3 e 4), [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md) (itens 1 a 3), [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) (itens 1, 3, 4 e 6), issues [#75](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/75), [#76](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/76), [#94](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/94) e [#95](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/95). Da Imobiliária Aberta v0.10.0: [ADR-023](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.10.0/docs/adr/adr-023-feed-do-marketplace-v2.md), [guia do feed](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.10.0/docs/api/README.md), [OpenAPI do v2](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.10.0/docs/api/marketplace-feed-v2.openapi.json) e [aviso de mudança](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.10.0/docs/api/marketplace/README.md#aviso-de-mudança). O [ADR-011](adr-011-copia-local-das-fotos.md) ajusta os itens 1 (versão mínima v0.11.0, sem recusar o feed 2.0), 4 (a oferta só fica visível com as fotos prontas) e 6 (as fotos têm concessão própria)

---

## Contexto

A Imobiliária Aberta v0.10.0 trocou o feed v1 pelo **feed v2, sem compatibilidade**: a instalação não serve mais o `/v1`, e o `feed_endpoint` dos metadados aponta para o `/v2`. A versão do protocolo de conexão continua `"1"`, e o item de oferta é o mesmo do v1.1. O v2 traz três mecanismos, todos com a chave do feed:

- **leitura completa** paginada por cursor, até `nextCursor` nulo;
- **busca por ids**, com até 100 ids por pedido;
- **aviso de mudança**, um `POST` da instalação ao marketplace só com os ids que mudaram.

A vitrine foi feita para o v1 (ADR-001, item 4; ADR-008, item 1): um pedido por leitura, a cada 30 minutos, com a retirada do que não veio na mesma transação. As forças em jogo:

- **Não há vitrine em produção.** O projeto está em desenvolvimento, e só existem conexões de teste.
- **A ausência mudou de sentido.** Numa página, uma oferta que falta não significa nada. Só depois da última página a vitrine pode retirar, e só o que não foi confirmado desde o início. Retirar no meio apagaria ofertas válidas.
- **Dois caminhos gravam as mesmas ofertas.** Uma busca por ids e uma página podem trazer versões diferentes da mesma oferta. Se correrem ao mesmo tempo, a resposta mais antiga pode ser gravada por último.
- **O limite é por chave.** Páginas e buscas somam no máximo 60 pedidos por minuto.
- **O aviso vem de fora.** A rota é pública, precisa responder em até 5 segundos e pode receber avisos repetidos, fora de ordem ou falsos.

---

## Decisão

A vitrine lê **só o feed v2**. As mudanças chegam pelo aviso e são buscadas por id, e uma leitura completa periódica (uma **passada**) reconcilia o que o aviso não trouxe. O contrato é o guia do feed e o OpenAPI do v2; este ADR fixa o que é da vitrine.

### 1. Versões aceitas

- **Só o v2, sem convivência com o v1.** A leitura do v1 sai do código. O envelope precisa ter `version` com MAJOR `2`; qualquer `2.x` é aceito, e os campos desconhecidos são mantidos no payload, como hoje. Outro MAJOR é erro da leitura (`unsupported_version`) e não retira ofertas.
- **Regra de produto:** a vitrine aceita a **Imobiliária Aberta v0.10.0 ou superior**, ou outro software que implemente o protocolo de marketplace v1 **e o feed v2**. Isso substitui o mínimo de v0.8.0.
- **O `/conectar` recusa a versão antiga antes do consentimento.** As versões 0.8 e 0.9 falam o protocolo `"1"`, mas anunciam um `feed_endpoint` terminado em `/api/marketplace/v1/offers`. Depois de conferir o resto dos metadados, a vitrine reconhece esse final e recusa com o motivo `outdated_feed`. É só um reconhecimento do endereço antigo: o endereço do feed continua lido dos metadados, nunca montado, e um caminho desconhecido é aceito e julgado pelo `version` da primeira leitura.

| Motivo | Quando | Mensagem ao corretor |
| --- | --- | --- |
| `no_metadata` | Sem metadados ou sem o objeto `imobiliaria_aberta` | "Este site não usa a Imobiliária Aberta, ou usa uma versão antiga, que ainda não conecta a marketplaces. Peça ao responsável pelo site para atualizar para a versão 0.10.0 ou mais nova." |
| `outdated_feed` (novo) | `feed_endpoint` do feed v1 | "Este site usa uma versão da Imobiliária Aberta anterior à 0.10.0, com um formato de ofertas que a vitrine não lê. Peça ao responsável pelo site para atualizar e conecte de novo." |

Os outros motivos (`incompatible_protocol`, `invalid_metadata` e `unreachable`) não mudam. A introdução de `/conectar` passa a citar a 0.10.0.

### 2. Conexões existentes

- O `feed_endpoint` gravado **só muda na reconexão**, que já grava os metadados novos, troca a chave e agenda a leitura (ADR-008, item 4). Não há migração de dados nem atualização automática.
- Até reconectar, a leitura falha sem retirar ofertas: `404` num site já atualizado, `unsupported_version` num site ainda no v1. O texto do erro no painel diz que o corretor precisa **atualizar o site, se for o caso, e conectar de novo**. Passados `SITE_STALE_AFTER` e `SITE_STALE_RETIRE_AFTER`, valem as regras do ADR-003.
- **O aviso também exige nova autorização.** A instalação só avisa quem declarava `feed.notify` e `webhook_endpoint` no último consentimento. Os sites de teste são reconectados, e a vitrine não manda nenhum aviso próprio ao corretor. Um site reconectado depois da #75 e antes da #95 precisa ser reconectado mais uma vez para receber avisos.

### 3. Documento do cliente e rota do aviso

- O `/oauth/client.json` passa a declarar `capabilities` `["feed.read", "feed.notify"]` e `webhook_endpoint` `PUBLIC_URL` + **`/api/conexoes/avisos`**. A declaração entra **no mesmo PR da rota** (#95), para nenhuma instalação avisar um endereço que não existe.
- `POST /api/conexoes/avisos` é pública e autenticada pelo `connection_token`, com o tratamento do endpoint de status: formato conferido antes do banco, busca pelo SHA-256, `timingSafeEqual` e um `401` único.
- **A rota só enfileira.** Ela valida o corpo (até 16 KiB, `change-notice-v1`, ignorando campos desconhecidos), grava o aviso e responde `202`. Nenhuma chamada a site acontece nela.
- Um `eventId` repetido no mesmo site responde `202` e só soma uma repetição no aviso já gravado. Corpo inválido responde `400`.
- **Limites:** 30 avisos por minuto por conexão e 120 por IP. Acima disso, `429` com `Retry-After`, sem gravar nada. O limite por conexão deixa folga para a maior rajada prevista na especificação: até 2.000 ofertas em avisos de 100, mais o do anunciante.
- Uma conexão `rejected` ou `ended` responde `202`, e o aviso é gravado como descartado. O `401` faria a instalação repetir o envio.

### 4. Leitura completa

- **Pedidos:** `GET {feed_endpoint}?limit=200&cursor=`, com o cursor devolvido como veio (até 512 caracteres, fora do log). São **200 ofertas por página**: com as versões reduzidas das fotos (feed 2.1), uma oferta com muitas fotos passa de 20 KB, e 500 delas chegariam perto de `FEED_MAX_RESPONSE_BYTES` e de `FEED_TIMEOUT`, que passam a valer **por pedido**.
- **Cada página é gravada na própria transação**, com o anunciante dela, e as ofertas ficam visíveis conforme chegam. Num site novo, nada aparece antes do fim da primeira passada, porque a visibilidade depende de `last_success_at`.
- **Retirada por marcação.** `offers` ganha `confirmed_at`, gravado em toda oferta válida recebida, por página ou por busca, **inclusive as que não mudaram** (`payload_hash` igual). A passada anota o início antes da primeira página. Depois da última, numa transação, ela retira as ofertas ativas do site com `confirmed_at` nulo ou anterior ao início e grava o sucesso. Durante a passada, `confirmed_at` nunca é gravado com valor menor que o início, para um ajuste do relógio não retirar o que acabou de chegar.
- **Oferta recusada não é confirmada** e sai no fim da passada, como hoje.
- **Interrupção não retira nada:** rede, prazo, `4xx`, `5xx`, `429`, página inválida ou encerramento do worker. O que já foi gravado fica, e a próxima passada **recomeça do início**; o cursor não é guardado. A exceção é o `401`, que encerra a conexão em qualquer ponto (ADR-008, item 6).
- **`invalid_cursor`** recomeça a passada na hora, com um **novo início**, uma vez. Na segunda, é falha.
- **Proteção contra um site que não termina:** no máximo 100 páginas (20 mil ofertas) e 10 minutos por passada, conferidos antes de pedir cada página, e falha se o cursor se repetir. Nos três casos nada é retirado, e o erro aparece no painel.

### 5. Reconciliação

| Variável | Antes | Agora |
| --- | --- | --- |
| `FEED_READ_INTERVAL` | 30 min; de 1 min a 24 h | Intervalo entre **leituras completas**: padrão **4 h**, de 1 min a **6 h** |
| `SITE_STALE_AFTER` | 72 h; pelo menos o dobro do intervalo | Sem mudança |

- O nome `FEED_READ_INTERVAL` fica. A especificação recomenda no máximo 6 horas entre duas leituras completas. A fase de cada site (#5) pode adiar a leitura seguinte em até uma vez e meia o intervalo, depois de uma leitura fora da fase: com 4 horas, esse pior caso dá exatamente 6.
- **Só a passada completa conta como sucesso do site:** ela grava `last_success_at`, `last_result`, `last_error` e zera `consecutive_failures`. Uma busca que dá certo não prova que as outras ofertas continuam no ar, então não adia a ocultação por `SITE_STALE_AFTER`.
- A espera crescente da passada (1 min, dobrando) passa a ter teto de **1 hora**, ou do intervalo, se for menor. Com o teto antigo, um site que voltasse do ar esperaria até 4 horas.
- A leitura completa continua imediata ao conectar, reconectar, reativar e em "Ler agora".

### 6. Uma concessão por site

- **A concessão (`lease_until`) é do site, não da leitura.** Quem a tem é o único a falar com o feed daquele site, seja numa passada, seja numa busca por ids. Nunca há dois pedidos ao mesmo site ao mesmo tempo.
- **Renovação:** a concessão continua curta, `FEED_TIMEOUT` + 60 s, e é renovada **antes de cada pedido**, com um `UPDATE` que só vale se a concessão ainda for desta leitura, a `key_version` for a mesma e o estado ainda for legível. Se não valer, a leitura para ali. Cada gravação confere as três coisas de novo, como hoje. Um worker que cai libera o site em até 90 segundos (com o `FEED_TIMEOUT` padrão), qualquer que seja o tamanho do catálogo.
- **Quando um aviso chega no meio de uma passada,** quem tem a concessão atende os avisos pendentes **entre duas páginas** e continua. O aviso espera no máximo uma página. As respostas são gravadas na ordem em que foram pedidas, então uma resposta antiga nunca sobrescreve uma nova, e a oferta trazida pela busca fica confirmada para a retirada.
- No encerramento do worker, a leitura termina o pedido em andamento, libera a concessão e sai. A passada fica vencida na fila e não conta como falha.

### 7. Fila e limite de pedidos

- **Mesmo worker e mesmo pool** (`FEED_CONCURRENCY`). Um site entra na fila quando a passada venceu (`next_read_at`) **ou** quando tem aviso pendente. A reivindicação pega primeiro o que venceu ou chegou há mais tempo, sem prioridade fixa: nem os avisos param as passadas, nem o contrário. O aviso é atendido em até um ciclo (15 s), se houver vaga no pool.
- **Espaçamento:** quem tem a concessão espera **1,2 s entre o início de um pedido e o do seguinte** para o mesmo site, o que dá no máximo 50 por minuto. A folga de 10 cobre a troca entre uma leitura e a próxima. Não há contador compartilhado: a concessão única já garante um só emissor por chave. O primeiro pedido não espera, então o site comum, de uma página, não perde tempo.
- **Espera comum do site (`retry_at`).** Uma falha em qualquer pedido adia **todo** o trabalho daquele site, passada e avisos, por pelo menos a espera crescente e o `Retry-After`. "Ler agora", a reativação e a reconexão limpam a espera, como hoje.
- **Os avisos ficam numa tabela própria, `change_notices`**, com unicidade por site e `eventId`, a `key_version` do recebimento, os ids, as tentativas e o resultado. A rota não altera `site_connections`. As transações de gravação do worker travam a conexão com `FOR NO KEY UPDATE`, que não bloqueia a inclusão do aviso: com `FOR UPDATE`, a chave estrangeira faria a rota esperar a gravação da página.

Os avisos pendentes de um site são atendidos juntos:

| Tipo | O que a vitrine faz |
| --- | --- |
| `connection.revoked` | Pede uma página com `limit=1`. Só um `401` encerra a conexão; com `200`, o aviso é descartado (`not_confirmed`). É o primeiro a ser atendido |
| `offers.changed` | Junta os ids sem repetição e busca de 100 em 100 em `{feed_endpoint}/lookup` (caminho definido na especificação). Numa transação por busca, grava o que voltou, retira **só os ids pedidos** que não voltaram ou foram recusados, e ignora oferta não pedida |
| `advertiser.changed` | Atualiza o anunciante. Serve qualquer resposta do feed pedida depois do aviso; sem nenhuma, pede uma página com `limit=1`, sem gravar a oferta |
| `catalog.reset` | Antecipa a passada, no máximo uma vez a cada 5 minutos por site |

- **Uma passada que termina atende os avisos recebidos antes do início dela** (`covered`). Por isso, com a passada vencida, a vitrine começa por ela. **Se a passada anterior falhou,** ela busca entre as páginas também os avisos que já estavam pendentes, menos os que já falharam numa busca: num site cuja passada nunca termina, uma oferta retirada não pode ficar no ar até `SITE_STALE_AFTER`. Com mais de 1.000 ids pendentes num site, ela antecipa a passada em vez de fazer mais de 10 buscas.
- **Busca que falha** não retira nada e, se estava entre duas páginas, interrompe a passada. Os avisos continuam pendentes e são tentados de novo em 1, 2, 4 e 8 minutos. Na quinta falha, eles saem da fila (`gave_up`) e a passada é antecipada: ela cobre o que faltou, e a falha dela é a que aparece como problema do site.
- **Conexão fechada ou reconectada** depois do recebimento: o aviso é descartado (`connection_closed` ou `reconnected`). A reconexão já agenda uma passada.

### 8. Registro

| Onde | O que entra |
| --- | --- |
| `site_reads` | Uma linha por passada (`kind = full`) e uma por grupo de avisos atendido (`kind = notices`), com **páginas lidas, buscas**, ofertas vistas, gravadas, retiradas e recusadas. A passada interrompida registra o que fez até parar |
| `change_notices` | Cada aviso aceito: tipo, quantidade de ids, recebimento, repetições, atendimento e o resultado: `done`, `covered`, `gave_up` ou descartado com o motivo |
| Painel, detalhe do site | As 20 últimas passadas, com as páginas; os 20 últimos avisos, com o resultado ou o motivo do descarte; "Nenhum aviso recebido" quando não houver |
| Log | Id do site, `eventId`, tipo e contagens. Nunca o token, o corpo do aviso, o cursor ou a chave |
| Auditoria | **Não** registra avisos. Só o efeito que muda a conexão (`site.ended_by_feed`), como hoje |

- O que a rota recusa (`401`, `400` e `429`) vai só para o log: um remetente recusado não pode fazer o banco crescer.
- `change_notices` segue a retenção de `site_reads` (`READ_LOG_RETENTION_DAYS`, padrão de 30 dias e mínimo de 1), o que atende as 24 horas recomendadas para descartar repetidos. Um aviso pendente não é apagado. A tabela some com o site e não guarda dado pessoal: só ids de oferta.

---

## Alternativas consideradas

### A — Ler v1 e v2 durante uma transição — *rejeitada porque* não há vitrine em produção. Manter os dois dobraria o contrato, os testes e a regra de retirada sem atender ninguém.

### B — Reler os metadados da instalação quando o feed responder `404` e atualizar o `feed_endpoint` — *rejeitada por ora porque* só serviria às conexões de teste, e elas precisam de nova autorização de qualquer forma para receber o aviso. Um `404` também pode ser uma falha passageira. Deve voltar à discussão antes de um feed v3, se houver vitrine em produção.

### C — Aceitar o site antigo em `/conectar` e falhar na primeira leitura — *rejeitada porque* o corretor autorizaria, veria "Site conectado" e não saberia que as ofertas nunca vão aparecer.

### D — Manter a leitura completa a cada 30 minutos — *rejeitada porque* o aviso já traz as mudanças em minutos. A cada 30 minutos, a vitrine releria os catálogos inteiros 48 vezes por dia em hospedagens compartilhadas, sem mudança na maioria das vezes. Quem tem muitos sites sem aviso pode reduzir o intervalo.

### E — Intervalo padrão de 6 horas — *rejeitada porque* a fase do site pode esticar a leitura seguinte para até 9 horas, acima do recomendado.

### F — Busca por ids ao mesmo tempo que a passada — *rejeitada porque* exige dividir o limite de 60 pedidos entre processos e decidir qual resposta é a mais nova a cada gravação. O ganho seria de segundos: a espera entre duas páginas.

### G — Uma concessão longa, que cubra a passada inteira — *rejeitada porque* um worker que caísse deixaria o site parado até ela vencer, e o tamanho do catálogo não é conhecido no início.

### H — Contador de pedidos por chave no banco — *rejeitada porque* acrescenta uma gravação por pedido para um caso que a concessão única já resolve. O `429` com `Retry-After` continua como rede de segurança.

### I — Guardar o cursor e continuar a passada interrompida — *rejeitada porque* a retirada dependeria de um início antigo, guardado entre reinícios e reconexões. Com 200 ofertas por página, a maioria dos sites cabe em uma ou duas páginas.

### J — Retirar pela lista de ids vistos, em memória — *rejeitada porque* a lista some com o processo e não pode ser conferida depois. A coluna `confirmed_at` deixa a regra visível no banco e vale igual para páginas e buscas.

### K — Atender o aviso dentro da rota — *rejeitada porque* a resposta precisa sair em 5 segundos, e a rota pública passaria a fazer chamadas de saída a pedido de terceiros.

### L — Avisos na auditoria do painel — *rejeitada porque* a auditoria guarda ações sobre contas e conexões por um ano. Os avisos são rotina, vêm em volume e têm tabela própria.

---

## Consequências

### Positivas

- Uma mudança no site aparece na vitrine em minutos: o agrupamento da instalação (de 1 a 5 minutos) mais até 15 segundos, com vaga no pool.
- O trabalho acompanha as mudanças, não o tamanho dos catálogos. Com 300 sites, são cerca de 75 passadas por hora, em vez de 600.
- Uma leitura interrompida nunca retira ofertas, e a regra fica conferível no banco.
- Um aviso falso, repetido ou fora de ordem só provoca buscas, dentro do limite.
- A concessão única elimina a corrida entre busca e passada e a divisão do limite entre processos.
- Nenhuma dependência nova, nenhum serviço novo e nenhuma variável nova.

### Negativas / trade-offs

- Instalações da Imobiliária Aberta 0.8 e 0.9 não se conectam mais, e os sites de teste precisam ser reconectados à mão.
- Quando o aviso se perde, ou o site não o envia, o imóvel retirado pode ficar no ar até a passada seguinte: até 6 horas no padrão, contra 45 minutos antes.
- Cada passada grava `confirmed_at` em todas as ofertas do site, mesmo sem mudança. A coluna fica sem índice, para a atualização não mexer nos índices existentes.
- Durante uma passada, a vitrine pode mostrar por alguns minutos ofertas novas ao lado de outras já retiradas no site.
- A vitrine ganha uma rota pública de escrita e uma tabela que cresce com os avisos.

---

## Substitui e ajusta

Os ADRs aceitos não são reescritos; as regras abaixo passam a valer, e cada ADR ganhou uma nota que aponta para este.

| ADR | O que muda |
| --- | --- |
| [ADR-001](adr-001-hospedagem-e-stack.md) | O contrato lido é o feed v2. Item 3: a validação segue o schema do v2. Item 4: a leitura é uma passada de várias páginas, com uma transação por página e a retirada no fim; o intervalo padrão passa de 30 minutos para 4 horas; a fila também atende os avisos |
| [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md) | Item 1: a oferta também é retirada quando não volta numa busca por ids, e a ausência só conta depois da última página. Item 2: só a passada completa conta como leitura bem-sucedida. Item 3: `change_notices` entra na tabela de retenção, com o prazo de `site_reads` |
| [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) | Item 1: o feed é o v2. Item 3: o documento do cliente declara `feed.notify` e `webhook_endpoint`. Versão mínima: v0.10.0. Continuam valendo a conexão, as credenciais, os estados e o `401` |

---

## Plano de execução

O [blueprint de backend](../../architecture/blueprint/blueprint-backend.yaml) registra as regras como `planned` na seção `feed_v2`. Cada issue as leva para as seções do código que implementar.

| Issue | O que segue deste ADR |
| --- | --- |
| [#75](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/75) | Itens 1, 2, 4 e 5, e do item 6 a renovação da concessão e o encerramento. Do item 7, o espaçamento. Do item 8, `kind` e páginas em `site_reads` e no painel. Novos limites e padrão de `FEED_READ_INTERVAL` |
| [#94](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/94) (primeira parte da [#76](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/76)) | Do item 6, os avisos entre duas páginas. Item 7: `change_notices`, `retry_at`, a busca por ids e os quatro tipos. Do item 8, as buscas em `site_reads` e a limpeza |
| [#95](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/95) (segunda parte da #76) | Item 3: documento do cliente, rota e limites. Do item 8, os avisos no painel |

---

## Riscos

- **Aviso que não chega.** Uma instalação sem visitas pode não enviar o aviso, porque ela não tem tarefa garantida em segundo plano. A passada limita o atraso, e o painel mostra se o site já avisou alguma vez.
- **Página grande ou site lento.** Uma página acima de `FEED_MAX_RESPONSE_BYTES` ou de `FEED_TIMEOUT` interrompe todas as passadas daquele site, que acaba oculto por `SITE_STALE_AFTER`. O erro aparece no painel, e o operador pode aumentar os limites. O teste de volume ([#18](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/18)) deve conferir as 200 ofertas por página.
- **Site conectado que abusa dos avisos.** Com um token válido, ele pode ocupar uma vaga do pool com buscas no próprio feed. O limite da rota, o espaçamento, a antecipação a cada 5 minutos e a ordem de chegada contêm o efeito, e o operador pode encerrar a conexão.
- **Mudança de caminho sem nova versão do protocolo.** A Imobiliária Aberta trocou o feed sem mudar `protocol_versions`. Se fizer isso de novo, a vitrine só percebe na leitura, por `unsupported_version` ou `404`. Suportar outro MAJOR do feed vira ADR novo.
