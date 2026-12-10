# Handbook backend

Guia prático para o código em `src/`, os templates do painel, as migrações e os testes. Fonte normativa: [`../blueprint/blueprint-backend.yaml`](../blueprint/blueprint-backend.yaml). Leia este handbook **antes** de codificar.

> **Status:** o esqueleto (#3) criou os três processos, a configuração, o banco com as migrações iniciais (extensões, municípios do IBGE e batimento do worker), o motor Liquid, a página inicial e o `/healthz`. As seções marcadas como *planned* descrevem as regras decididas; as issues seguintes preenchem os detalhes reais e mudam o status. O layout de `src/` está em `project_structure` do [blueprint de backend](../blueprint/blueprint-backend.yaml), e os comandos no [guia de desenvolvimento](../../docs/desenvolvimento.md).

---

## 1. Os três processos

A mesma imagem roda três processos ([ADR-001](../../docs/adr/adr-001-hospedagem-e-stack.md), item 9):

| Processo | Entrada | Faz | Não faz |
| --- | --- | --- | --- |
| `web` | `src/web.ts` | Páginas públicas, painel, `/healthz` | Ler feed em segundo plano, migrar o banco |
| `worker` | `src/worker.ts` | Fila de leitura dos feeds, limpeza (ADR-003), batimento | Servir HTTP, renderizar páginas |
| `cli` / `migrate` | `src/cli.ts` | Migrações, chave mestra, contas, leitura sob demanda, healthcheck | Ficar rodando |

**Faça:** coloque a regra de negócio em módulos compartilhados (`src/feed/`, `src/offers/`...) e deixe os arquivos de entrada só com a montagem.
**Não faça:** um módulo que sabe se está no `web` ou no `worker`; um agendador dentro do `web` (alternativa Q do ADR-001).

---

## 2. Configuração *(planned)*

- Toda variável passa pelo schema TypeBox em `src/config.ts`. Variável nova entra no schema, no `.env.example` (com valor fictício) e na tabela do [handbook de infra](handbook-infra.md#3-variáveis-de-ambiente) no mesmo PR.
- A configuração não fica no banco. O painel cuida só de sites e contas.
- O erro de configuração diz **qual** variável falhou, sem ecoar o valor.

---

## 3. Banco e migrações *(planned)*

1. Altere o schema Drizzle.
2. Gere a migração com o drizzle-kit e **revise o SQL** no PR.
3. Mudança incompatível: expanda numa versão e contraia na seguinte. A imagem anterior precisa funcionar com o banco migrado.
4. Não aplique migração no `web` nem no `worker`. Só o serviço `migrate` migra.

**Modelo das ofertas:** colunas de consulta mais o `payload` em `jsonb` ([ADR-001](../../docs/adr/adr-001-hospedagem-e-stack.md), item 3). Um campo do payload só vira coluna quando precisa de filtro ou ordenação frequente. A oferta retirada é um **marcador**, com payload e colunas de busca `null` ([ADR-003](../../docs/adr/adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md)).

**Faça:** `timestamptz` em UTC, dinheiro em centavos, `CHECK` nos enumerados (`status`, `role`).
**Não faça:** tabelas para fotos, características ou responsável (alternativa M do ADR-001); colunas geradas com `unaccent` (não é imutável).

---

## 4. Leitura do feed *(planned)*

### Fluxo de uma leitura

1. O worker reivindica o site com `SELECT ... FOR UPDATE SKIP LOCKED`, grava `lease_until` e **fecha a transação**.
2. Decifra a chave e chama o feed pelo **cliente seguro** (`src/net/`).
3. Valida o envelope e cada oferta pelo contrato v1, **mantendo campos desconhecidos**.
4. Numa transação: grava as ofertas que mudaram (`payload_hash`), transforma em marcador as que saíram, atualiza o `advertiser` e o registro da leitura.
5. Calcula o próximo `next_read_at`.

### Respostas

| Situação | Ofertas | Site |
| --- | --- | --- |
| `200` válido | Atualizadas, e as que saíram viram marcador | Zera as falhas e grava `last_success_at` |
| Oferta inválida ou acima de 256 KB | Só ela é recusada | Aviso no histórico de leituras |
| Rede, tempo, `5xx`, envelope inválido | **Mantidas** | Espera crescente. A partir de 3 falhas, aparece com problema |
| `429` | Mantidas | Adia pelo `Retry-After` |
| `401` | Viram marcadores | Suspenso, com `revoked` |
| Sem sucesso há mais de `SITE_STALE_AFTER` | Ocultadas (não apagadas) | — |
| Sem sucesso há mais de `SITE_STALE_RETIRE_AFTER` | Viram marcadores | — |

**Faça:** use o mesmo código para o worker, o `read-site` do CLI e o "Ler agora" do painel, respeitando a concessão.
**Não faça:** apagar ofertas numa falha temporária; seguir redirecionamento; pôr a chave na URL; usar `fetch` global ou outro cliente HTTP para falar com um site.

---

## 5. Municípios *(planned)*

Resolva `city_code` pela tabela do IBGE ([ADR-005](../../docs/adr/adr-005-municipios-pela-tabela-do-ibge.md)): primeiro o `cityCode`, depois o nome com a UF, e por fim o nome sem UF, aceito só se for único no país. Se nada resolver, grave `null` e registre um aviso no histórico do site. Exiba o nome e a UF da tabela.

---

## 6. Páginas públicas *(planned)*

### Regra de visibilidade

Toda consulta pública usa **a mesma** função de visibilidade de `src/offers/`:

```text
offer.status = active
AND site.status = active
AND site.last_success_at > agora - SITE_STALE_AFTER
AND coalesce(availability_checked_at, published_at) > agora - AVAILABILITY_MAX_AGE
```

**Não faça:** filtros de visibilidade escritos à mão numa rota. Se precisar de outra condição, acrescente-a à função e aos testes.

### Rotas e respostas ([ADR-004](../../docs/adr/adr-004-urls-canonica-e-indexacao.md))

| Rota | Resposta |
| --- | --- |
| `/<uf>/<municipio>[/<tipo>]` | `200` com ofertas visíveis, ou `404` sem oferta |
| `/busca?…` | `200` com `noindex, follow`; com `q` e a busca textual desligada, `301` para a mesma busca sem `q` |
| `/imovel/<slug>` | `200` se visível, `301` se o slug mudou, `404` se ativa mas oculta ou inexistente, `410` se for marcador |

- **Canônica da oferta** = `url` da oferta no site do corretor. O sitemap **não lista ofertas**.
- **Contato** = `whatsappUrl` do responsável (ou do anunciante) e `listingUrl`. Nunca um número, formulário ou página da vitrine.
- **Localização** nunca mais precisa que `location.precision`.

### Modelos de visão

Cada página monta um modelo de visão tipado em `src/views/`, com os campos do [catálogo do blueprint de tema](../blueprint/blueprint-tema.yaml). Esse catálogo é a **API do tema** ([ADR-006](../../docs/adr/adr-006-contrato-do-tema.md)): acrescentar um campo sobe o MINOR da API, e remover ou renomear sobe o MAJOR e exige versão maior da vitrine. Atualize o catálogo no mesmo PR.

**Não faça:** passar o `payload`, a config ou uma linha do banco direto para o template; montar HTML em string fora dos campos `*Html` gerados pelo `src/seo/`.

---

## 7. Painel: autenticação, papéis e auditoria *(planned)*

### Nova rota do painel

1. Registre a rota no plugin `src/routes/panel/` da área.
2. Declare a permissão: `config: { permission: 'sites:write' }`. As únicas rotas sem permissão são entrar, código e ativar, com `config: { public: true }`.
3. Formulário: inclua o token de CSRF. A rota só aceita `POST` para mudar estado.
4. Grave a ação na auditoria, na mesma transação, sem segredos.
5. Teste: o papel com a permissão consegue, o papel sem ela recebe `403` e o visitante sem sessão é redirecionado à entrada.

Uma rota sem `permission` é **negada por padrão**, e o teste que percorre as rotas falha.

### Matriz ([ADR-002](../../docs/adr/adr-002-autenticacao-e-papeis-do-painel.md))

| Permissão | `operator` | `admin` |
| --- | --- | --- |
| `sites:read`, `sites:write`, `sites:test`, `sites:read_now`, `sites:suspend`, `sites:terms` | ✓ | ✓ |
| `sites:delete`, `accounts:manage`, `audit:read` | | ✓ |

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

**Faça:** guarde `state`, `nonce` e o verificador PKCE no cookie HMAC `SameSite=Lax`; termine o retorno com uma página que navega para `/painel` (um `302` perde o cookie `SameSite=Strict`); trate a falta de papel no claim como recusa auditada.
**Não faça:** casar conta por e-mail; carregar script do IdP na página; aceitar um cabeçalho de proxy como identidade; deixar a rota de senha ativa no modo `oidc`.

---

## 8. Logs *(planned)*

- Use o logger do Fastify (pino). Os caminhos redigidos estão no blueprint (`logging`).
- Nas rotas públicas, registre o método, o padrão da rota, o status e a duração. Não registre o IP do visitante nem a query string.
- Nunca registre chave, senha, código, token, cookie ou o corpo cru de uma resposta do feed.

---

## 9. Testes *(planned)*

- Rotas com `fastify.inject()`, sobre `buildApp()`.
- Feed simulado com o `MockAgent` do undici: campos desconhecidos, oferta acima do limite, `401`, `429`, `5xx` e envelope inválido.
- PostgreSQL real para as consultas, a busca (ligada e desligada), a fila (dois workers simultâneos) e a visibilidade.
- TOTP com os vetores da RFC 6238.
- Renderização com campos `null`, e cada modelo de visão comparado ao catálogo do tema.
- Dados fictícios: domínios `example.com` ou `.test`, nomes e telefones inventados, chaves geradas no teste.

---

## 10. Checklist de segurança

Use este checklist em todo PR que toque **autenticação, painel, chaves do feed, leitura do feed, dados pessoais, renderização ou cabeçalhos HTTP**.

**Chaves e segredos**

- [ ] A chave do feed só é decifrada no momento da leitura e não volta à tela, ao log nem à resposta HTTP (há teste).
- [ ] Segredo novo é cifrado no formato `v1`, com AAD do dono, e entra no `reencrypt-keys`.
- [ ] Nenhuma chave derivada é reaproveitada para duas finalidades (HKDF com `info` própria).

**Leitura do feed (SSRF)**

- [ ] Toda chamada a um site passa pelo cliente de `src/net/`.
- [ ] Os testes cobrem: HTTP recusado, redirecionamento recusado, IP privado recusado (também por DNS), resposta acima do limite.
- [ ] As URLs que vêm do feed (oferta e fotos) são `https:`, e a da oferta está no domínio do site.

**Painel**

- [ ] A rota declara `permission`, e há teste para o papel sem permissão.
- [ ] O `POST` confere `Origin` e o token de CSRF. Nenhum `GET` muda estado.
- [ ] A ação sensível entra na auditoria sem segredo.
- [ ] A entrada e a ativação respeitam o limite por IP e a espera por conta, com mensagem de erro única.
- [ ] A mudança de senha, de papel ou de acesso encerra as sessões da conta.
- [ ] Modo `oidc`: `state`, `nonce`, PKCE, emissor e público validados; conta por emissor + `sub`; `sub` sem vínculo e claim sem papel são recusados; nenhum token nem segredo do cliente no log.

**Dados pessoais ([ADR-003](../../docs/adr/adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md))**

- [ ] A oferta retirada vira marcador sem payload na mesma transação.
- [ ] O dado novo guardado tem prazo de retenção e entra na limpeza.
- [ ] O log não ganhou IP de visitante, query string nem dado do responsável.

**Renderização**

- [ ] O template recebe só o modelo de visão. `raw` aparece só em campos `*Html` gerados pela vitrine.
- [ ] Nenhum script ou estilo inline (a CSP bloqueia).
- [ ] Os links de contato vêm prontos do modelo de visão e levam ao corretor.

**Erros**

- [ ] As respostas de erro não mostram stack, SQL, caminho do servidor nem resposta crua do feed.
