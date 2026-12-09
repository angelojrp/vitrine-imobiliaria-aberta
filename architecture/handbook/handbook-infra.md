# Handbook infra

Guia prático para a imagem, o Docker Compose, a configuração, o CI e a operação. Fonte normativa: [`../blueprint/blueprint-infra.yaml`](../blueprint/blueprint-infra.yaml). Leia este handbook **antes** de mexer em `Dockerfile`, `compose*.yaml`, `Caddyfile`, `Makefile`, `.github/` ou `scripts/`.

> **Status:** ainda não há código. As seções de ambiente local, comandos, armadilhas e CI são preenchidas pela #3. A operação é detalhada no guia de operação (#11).

---

## 1. Onde a vitrine roda

Contêineres Docker num servidor Linux com **processo persistente** ([ADR-001](../../docs/adr/adr-001-hospedagem-e-stack.md), item 1): mínimo de 2 vCPU, 4 GB de RAM e 40 GB de SSD, Docker Engine 24+ e Compose v2. Hospedagem compartilhada e serverless não são suportadas, porque a leitura dos feeds precisa rodar mesmo sem visitas.

**Não faça:** citar provedores de hospedagem pelo nome na documentação. Descreva requisitos. A exceção é o relatório do teste de volume (#11), que registra onde a medição foi feita.

---

## 2. Serviços do Compose *(planned)*

| Serviço | Comando | Porta | Observações |
| --- | --- | --- | --- |
| `db` | PostgreSQL 18, versão maior fixada | Nenhuma publicada | Volume nomeado, `pg_isready` |
| `migrate` | Migrações, execução única | — | `web` e `worker` esperam `service_completed_successfully` |
| `web` | `node dist/web.js` | `127.0.0.1:3000` sem o perfil `proxy` | Tema montado somente leitura, `/healthz` |
| `worker` | `node dist/worker.js` | — | Healthcheck pelo batimento |
| `caddy` | Perfil `proxy` | 80 e 443 | HTTPS automático |

**Faça:** use `read_only: true`, `tmpfs: /tmp`, `cap_drop: [ALL]` e `no-new-privileges` em `web`, `worker` e `migrate`; ative a rotação de logs do Docker; prefira `FEED_KEYS_FILE` com os secrets do Docker.
**Não faça:** publicar a porta do banco; aplicar migração no `web` ou no `worker`; pôr o tema, o `.env` ou chaves dentro da imagem; instalar `curl` na imagem só para o healthcheck (use `node dist/cli.js healthcheck`).

---

## 3. Variáveis de ambiente

*Status: planned.*

A lista completa e os padrões ficam em `config.variables` do [blueprint de backend](../blueprint/blueprint-backend.yaml). O `.env.example` documenta todas, com valores fictícios.

| Grupo | Variáveis |
| --- | --- |
| Obrigatórias | `DATABASE_URL`, `PUBLIC_URL`, `FEED_KEYS` (ou `FEED_KEYS_FILE`), `FEED_KEY_ACTIVE` |
| Tema e busca | `THEME_DIR`, `SEARCH_TEXT_ENABLED` |
| Leitura do feed | `FEED_READ_INTERVAL`, `FEED_CONCURRENCY`, `FEED_TIMEOUT`, `FEED_MAX_RESPONSE_BYTES`, `FEED_MAX_OFFER_BYTES`, `FEED_ALLOW_PRIVATE` |
| Visibilidade e retenção | `SITE_STALE_AFTER`, `SITE_STALE_RETIRE_AFTER`, `AVAILABILITY_MAX_AGE`, `TOMBSTONE_RETENTION_DAYS`, `READ_LOG_RETENTION_DAYS`, `AUDIT_RETENTION_DAYS` |
| Rede e SEO | `TRUST_PROXY`, `ROBOTS_DISALLOW_ALL`, `PORT` |
| Autenticação ([ADR-007](../../docs/adr/adr-007-autenticacao-local-ou-oidc.md)) | `AUTH_MODE`; no modo `oidc`: `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET_FILE` (ou `OIDC_CLIENT_SECRET`), `OIDC_SCOPES`, `OIDC_LABEL`, `OIDC_ROLE_CLAIM`, `OIDC_ROLE_ADMIN`, `OIDC_ROLE_OPERATOR`, `OIDC_ALLOWED_DOMAIN`, `OIDC_MFA` |
| Diagnóstico | `LOG_LEVEL` |

**Não faça:** versionar o `.env`; usar `FEED_ALLOW_PRIVATE=true` fora do ambiente local e dos testes.

---

## 4. Ambiente local *(planned: #3)*

A #3 define o comando único que sobe o ambiente, os alvos do `Makefile` e as armadilhas conhecidas. Regras desde já:

- Portas publicadas só em `127.0.0.1`.
- Nada roda no host além de `docker`, `make` e `git`.
- O banco de testes é separado do banco de desenvolvimento.
- Para ler um Imobiliária Aberta local, use `FEED_ALLOW_PRIVATE=true`, só no ambiente local.

---

## 5. CI *(planned: #3)*

Em cada PR para `develop`: lint (Biome), verificação de tipos, testes com cobertura contra PostgreSQL real, metas de cobertura de `src/crypto/`, `src/net/`, `src/feed/`, `src/auth/` e `src/authz/`, build da imagem e `docs-check`.

**Faça:** chame no CI os mesmos alvos do `Makefile`; fixe as ações do GitHub por SHA; dê ao `GITHUB_TOKEN` só as permissões de que cada job precisa.
**Não faça:** pular testes de integração no CI por falta de banco: o job sobe um serviço `postgres:18`.

---

## 6. Publicação de versões *(planned)*

- A imagem multiarquitetura vai para o GitHub Container Registry com as tags `1.2.3`, `1.2` e `1`.
- Cada versão publica o `compose.yaml` e o `.env.example`, com notas que têm as seções de segurança, migrações, configuração e **templates do tema que mudaram** ([ADR-006](../../docs/adr/adr-006-contrato-do-tema.md)).
- Uma mudança incompatível da API do tema exige versão maior da vitrine.

---

## 7. Operação *(planned: #11)*

| Tarefa | Como |
| --- | --- |
| Primeiro acesso | `node dist/cli.js create-admin <usuario>` e ativação pelo link ([ADR-002](../../docs/adr/adr-002-autenticacao-e-papeis-do-painel.md)) |
| Recuperação | `node dist/cli.js reset-access <usuario>` |
| Modo de autenticação | `AUTH_MODE=local` (padrão) ou `oidc`, com o cliente cadastrado no IdP e retorno em `PUBLIC_URL/painel/oidc/retorno` ([ADR-007](../../docs/adr/adr-007-autenticacao-local-ou-oidc.md)) |
| IdP fora do ar (modo `oidc`) | `AUTH_MODE=local`, reiniciar o `web`, `reset-access <usuario>`; voltar para `oidc` depois do incidente |
| Backup do banco | `pg_dump` em formato custom, diário, fora do servidor, mantido por no máximo 30 dias ([ADR-003](../../docs/adr/adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md)) |
| Backup da chave mestra | Separado do banco. Sem ela, as chaves do feed e os segredos TOTP ficam ilegíveis |
| Atualização | Backup, troca da tag, `docker compose pull && docker compose up -d`, conferir o aviso de tema incompatível |
| Rotação da chave mestra | Nova chave em `FEED_KEYS`, `FEED_KEY_ACTIVE`, reiniciar, `reencrypt-keys`, retirar a antiga, reiniciar |
| Versão maior do PostgreSQL | Só com nota de versão, por dump e restauração |
| Restringir o painel | Opcional, por IP no proxy reverso, para `/painel` |

---

## 8. Checklist de segurança

Use este checklist em todo PR que toque a imagem, o Compose, o CI, a publicação ou o guia de operação.

- [ ] Nenhum segredo no repositório, na imagem ou no log do CI. O `.env.example` só tem valores fictícios.
- [ ] O segredo do cliente OIDC é lido por arquivo (`OIDC_CLIENT_SECRET_FILE`) nos exemplos de produção.
- [ ] A imagem roda como usuário sem privilégios e só com dependências de execução.
- [ ] A porta do banco não é publicada. A do `web` é publicada só em `127.0.0.1` sem o perfil `proxy`.
- [ ] `web`, `worker` e `migrate` mantêm `read_only`, `cap_drop: [ALL]` e `no-new-privileges`.
- [ ] O tema é montado somente leitura e só no `web`.
- [ ] As ações do GitHub estão fixadas por SHA, e o `GITHUB_TOKEN` tem permissões mínimas.
- [ ] `FEED_ALLOW_PRIVATE` não aparece ligado em nenhum arquivo de produção.
- [ ] A rotação de logs está ativa, e o guia recomenda rotação curta no proxy (ADR-003).
- [ ] O guia trata o backup da chave mestra como obrigatório e separado do banco.
