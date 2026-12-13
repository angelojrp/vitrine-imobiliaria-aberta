# ADR-003 — Retenção dos dados das ofertas e dos sites

- **Status:** Aceito
- **Data:** 2026-12-09
- **Deciders:** angelojrp (dono do produto)
- **Escopo:** backend
- **Relacionado:** [ADR-001](adr-001-hospedagem-e-stack.md) (itens 3 e 4), [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md), issue [#15](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/15), issues [#5](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/5), [#7](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/7) e [#10](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/10). O item 2 foi revisto pelo [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md). O [ADR-009](adr-009-leitura-pelo-feed-v2.md) ajusta os itens 1 a 3: retirada por marcação ou por busca, leitura bem-sucedida só com a passada completa e retenção dos avisos de mudança. O [ADR-011](adr-011-copia-local-das-fotos.md) ajusta os itens 1 a 3: as fotos copiadas saem com a oferta e têm retenção própria.

---

## Contexto

O ADR-001 guarda a oferta inteira em `payload` (`jsonb`) e prevê as colunas `status` e `removed_at` para a oferta retirada, que responde `410`. Ele não diz por quanto tempo os dados ficam guardados depois que a oferta sai do feed, nem o que acontece com eles quando o site é suspenso ou removido.

As forças em jogo:

- **Dados pessoais no payload.** O `responsible` traz nome, CRECI e WhatsApp do corretor. O `advertiser` traz WhatsApp e e-mail, e às vezes o anunciante é uma pessoa física. Quem opera a vitrine é o controlador desses dados perante a LGPD (README e #10).
- **O site do corretor é a fonte de verdade.** Quando a oferta sai do feed, a vitrine não tem mais finalidade para os dados dela.
- **SEO.** A #7 e a #8 pedem `410` para a oferta que saiu, e não `404`. Para isso a vitrine precisa lembrar que a URL existiu.
- **Volta da oferta.** Uma oferta pode sair e voltar ao feed (suspensa e reativada pelo corretor), e uma chave revogada pode ser trocada. O identificador e a URL na vitrine devem continuar os mesmos.
- **Backups.** O que é apagado do banco continua nos dumps até eles expirarem. O ADR-001 deixa o backup por conta de quem opera.

---

## Decisão

### 1. Oferta retirada vira marcador sem payload

Uma oferta é **retirada** quando sai do feed numa leitura bem-sucedida ou quando o site dela deixa de estar ativo (item 2). Na mesma transação da leitura, ou da mudança de estado do site:

- `status` passa a `removed`, e `removed_at` recebe o momento;
- `payload`, `search_vector`, `search_terms`, `price_cents` e `payload_hash` passam a `null`;
- ficam só os dados do **marcador**: `id`, `site_id`, `offer_id`, `property_id`, `slug`, `city_code`, `type`, `purpose`, `first_seen_at` e `removed_at`. Nenhum deles é dado pessoal.

A página da oferta retirada responde **`410`**, com links para a busca do mesmo município e tipo. Uma oferta que volta ao feed reaproveita o marcador: mantém o `id` e o `slug` e recebe o payload novo.

### 2. Site que deixa de estar ativo

- **Conexão `rejected` ou `ended`** retira todas as ofertas do site, como no item 1, na mesma transação da mudança de estado. Um `401` do feed encerra a conexão (`ended`). A chave cifrada é apagada quando a chave é revogada na instalação. Os demais dados do site (URL, `advertiser`, termo, estado e mensagem) ficam guardados, porque o operador precisa identificá-lo, até um admin remover o registro. Para voltar, o corretor autoriza de novo ([ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)).
- **Conexão `suspended`** (suspensão manual, temporária) **esconde** as ofertas sem retirá-las: a leitura continua, e a reativação as mostra na hora, com uma leitura imediata. O mesmo vale para `pending`, que guarda as ofertas para o operador moderar, sem exibi-las.
- **Site sem leitura bem-sucedida há mais que `SITE_STALE_AFTER`** (padrão de 72 horas) tem as ofertas **ocultadas** das páginas públicas, sem retirá-las: é uma falha temporária, e a próxima leitura bem-sucedida volta a mostrá-las. Se a falha durar mais que `SITE_STALE_RETIRE_AFTER` (padrão de 30 dias), as ofertas são retiradas como no item 1.
- **Remoção do site** (só admin, ADR-002, e só de conexão `rejected` ou `ended`) apaga o site, as ofertas, os marcadores e o histórico de leituras dele. A auditoria guarda só o id e o domínio do site.

### 3. Prazos de retenção

| Dado | Retenção | Depois |
| --- | --- | --- |
| Oferta ativa | Enquanto estiver no feed e o site estiver ativo | Vira marcador (item 1) |
| Marcador de oferta retirada | 180 dias depois de `removed_at` (`TOMBSTONE_RETENTION_DAYS`) | Apagado. A URL passa a responder `404` |
| Histórico de leituras do site (`site_reads`) | 30 dias (`READ_LOG_RETENTION_DAYS`) | Apagado. O site guarda só o resultado da última leitura |
| Sessões e links de ativação expirados | Até expirar | Apagados |
| Pedido de conexão em aberto (`connection_requests`) | 10 minutos | Apagado |
| Auditoria do painel | 365 dias (`AUDIT_RETENTION_DAYS`) | Apagada |
| Log da aplicação (stdout) | Rotação do Docker, configurada no Compose | Descartado pela rotação |

- A **limpeza** roda no worker, uma vez por hora, com um advisory lock do PostgreSQL para que só um worker a execute. Ela apaga em lotes, para não segurar trava longa.
- O **log da aplicação** não registra o IP do visitante nem a URL com parâmetros de busca nas rotas públicas. Registra o método, o padrão da rota, o status e a duração. O log de acesso do proxy, quando houver, fica a critério de quem opera, e o guia (#11) recomenda uma rotação curta.
- Os **backups** seguem a rotação definida por quem opera. O guia (#11) recomenda manter os dumps por no máximo 30 dias, e a política de privacidade (#10) informa isso.

### 4. Pedidos de titulares

Um corretor que pede a remoção dos próprios dados é atendido na fonte: ele retira a oferta ou o próprio nome do site dele, e a leitura seguinte reflete a mudança. Para a remoção imediata, o operador suspende ou encerra a conexão no painel, e um admin remove o registro. Não há edição manual de ofertas (o README não permite que a vitrine edite ofertas).

---

## Alternativas consideradas

### A — Manter o payload da oferta retirada por 30 dias — *rejeitada porque* guarda dados pessoais sem uso. A volta rápida de uma oferta não precisa deles: a leitura seguinte traz o payload de novo.

### B — Apagar tudo na hora, sem marcador — *rejeitada porque* a URL retirada responderia `404`, contra o que pedem a #7 e a #8, e uma oferta que volta ganharia outra URL.

### C — Marcador permanente — *rejeitada porque* acumula linhas sem fim. Em 180 dias, os buscadores já entenderam o `410`.

### D — Ocultar as ofertas de um site suspenso sem retirá-las — *rejeitada porque* a suspensão pode durar indefinidamente, e os dados pessoais ficariam guardados sem uso. Reativar o site faz uma leitura imediata, que repõe tudo. *Revista pelo [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md):* a suspensão do protocolo de marketplace v1 é temporária, a leitura continua e o estado `suspended` apenas esconde as ofertas. O risco de dados parados fica no painel, que mostra a idade do estado.

---

## Consequências

### Positivas

- A vitrine só guarda dados pessoais de ofertas que estão no ar.
- As URLs retiradas respondem `410` por 180 dias, e uma oferta que volta mantém a URL.
- As regras de retenção ficam num só lugar, a limpeza do worker, com prazos configuráveis.

### Negativas / trade-offs

- Reativar um site exige uma leitura completa do feed, em vez de só voltar a exibir as ofertas.
- O operador não consegue mostrar o que uma oferta retirada continha.
- Detalha o modelo do ADR-001 (item 3): `payload`, `price_cents` e `payload_hash` passam a aceitar `null`, e todas as consultas públicas precisam filtrar por `status = 'active'`.

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#34](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/34) | Aprovação, recusa, suspensão, reativação com leitura imediata, encerramento e remoção do site com as ofertas e os marcadores. |
| [#5](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/5) | Retirada como marcador na leitura, regra de `SITE_STALE_AFTER` e `SITE_STALE_RETIRE_AFTER`, histórico de leituras e a limpeza no worker. |
| [#7](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/7) | Página `410` a partir do marcador. |
| [#10](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/10) | Prazos de retenção e atendimento a titulares na política de privacidade. |
| [#11](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/11) | Rotação do log do proxy e prazo dos backups no guia. |

---

## Riscos

- **Consulta pública sem o filtro de estado.** A regra de visibilidade fica numa única função do módulo de ofertas, usada por todas as consultas públicas. Testes cobrem marcador, site suspenso e site parado.
- **Limpeza que não roda** (worker parado). O painel mostra a última execução da limpeza junto com o estado do worker.
