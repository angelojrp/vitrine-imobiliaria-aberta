# Handbook infra

Guia prático para a imagem, o Docker Compose, a configuração, o CI e a operação. Fonte normativa: [`../blueprint/blueprint-infra.yaml`](../blueprint/blueprint-infra.yaml). Leia este handbook **antes** de mexer em `Dockerfile`, `compose*.yaml`, `Caddyfile`, `Makefile`, `.github/`, `scripts/`, `demo/` ou `site/`.

> **Status:** o esqueleto (#3) implementou a imagem, o Compose, o ambiente local, os comandos e o CI; a #93, a publicação da imagem; a #108 e a #109, a imagem de demonstração e a publicação dela; a #107, a landing page; e a #151, as releases pelo Release Please. Os demais artefatos da versão e a operação (#11) seguem *planned*.

---

## 1. Onde a vitrine roda

Contêineres Docker num servidor Linux com **processo persistente** ([ADR-001](../../docs/adr/adr-001-hospedagem-e-stack.md), item 1): mínimo de 2 vCPU, 4 GB de RAM e 40 GB de SSD, Docker Engine 24+ e Compose v2. Hospedagem compartilhada e serverless não são suportadas, porque a leitura dos feeds precisa rodar mesmo sem visitas.

**Não faça:** citar provedores de hospedagem pelo nome na documentação. Descreva requisitos. A exceção é o relatório do teste de volume (#11), que registra onde a medição foi feita.

---

## 2. Imagem e serviços do Compose

A imagem sai do [`Dockerfile`](../../Dockerfile) em estágios: `deps` (todas as dependências), `build` (`tsc` para `dist/`), `prod-deps` (`npm ci --omit=dev`) e `runtime`, com Node.js 24 slim, usuário `node`, `dist/`, `templates/`, `drizzle/` e só as dependências de execução.

O [`compose.yaml`](../../compose.yaml) é o arquivo de produção. O [`compose.dev.yaml`](../../compose.dev.yaml) se sobrepõe a ele no ambiente local.

| Serviço | Comando | Porta | Observações |
| --- | --- | --- | --- |
| `db` | `postgres:18` (versão maior fixada) | Nenhuma publicada | Volume `db-data`, `shared_buffers` por `POSTGRES_SHARED_BUFFERS` (padrão 1 GB), `pg_isready` |
| `migrate` | `node dist/cli.js migrate` | — | Execução única, depois do `db` saudável |
| `media-init` | `chown node:node /media` | — | Execução única, antes do `worker`; root só com `CHOWN`, sem rede |
| `web` | `node dist/web.js` | `127.0.0.1:${WEB_PORT:-3000}` | `./theme` em `/theme` e `./media` em `/media`, somente leitura; healthcheck `node dist/cli.js healthcheck web` (`/healthz`) |
| `worker` | `node dist/worker.js` | — | `./media` em `/media`, com escrita; healthcheck `node dist/cli.js healthcheck worker` (batimento com menos de 2 minutos) |
| `caddy` | `caddy:2.11`, perfil `proxy` | 80 e 443 | [`Caddyfile`](../../Caddyfile) com HTTPS automático para `PUBLIC_URL` |

`web` e `worker` esperam o `migrate` terminar com sucesso (`service_completed_successfully`), e o `worker` espera também o `media-init`. O `DATABASE_URL` dos três é `postgres://db:5432`, sem credenciais. O Compose passa `POSTGRES_USER`, `POSTGRES_PASSWORD` e `POSTGRES_DB` como `PGUSER`, `PGPASSWORD` e `PGDATABASE`, que o postgres.js lê quando a URL não os traz. Assim a senha pode ter `/`, `#`, `%`, `@` ou `:` sem codificação.

Com o perfil `proxy`, a porta do `web` continua publicada em `127.0.0.1`, porque o Compose não remove uma porta por perfil. Ela não fica exposta para fora do servidor.

**Fotos copiadas** *(#118 e #119, [ADR-011](../../docs/adr/adr-011-copia-local-das-fotos.md))*: a pasta `./media` é montada em `/media` (`MEDIA_DIR`), com escrita no `worker` e **somente leitura** no `web`. Ela precisa pertencer ao usuário `node` da imagem (uid 1000): o serviço `media-init` roda `chown` a cada subida e termina, como root só com a capacidade `CHOWN` e sem rede. Assim funciona com a pasta criada pelo Docker (como `root`) ou pelo `make up` (com o usuário do host). Se o seu usuário não for o uid 1000, a pasta deixa de ser sua depois da primeira subida. Ela fica fora do Git e da imagem. Sem conseguir gravar nela, o `worker` **não inicia**, e o log diz o que falta: numa instalação antiga, atualize o `compose.yaml` junto com a imagem. As regras estão em `media_storage` do [blueprint de infra](../blueprint/blueprint-infra.yaml).

**Faça:** use `read_only: true`, `tmpfs: /tmp`, `cap_drop: [ALL]` e `no-new-privileges` em `web`, `worker` e `migrate`; ative a rotação de logs do Docker; prefira `FEED_KEYS_FILE` com os secrets do Docker.
**Não faça:** pôr a senha do banco dentro do `DATABASE_URL` no Compose (caracteres como `/`, `#` e `%` quebram a URL); publicar a porta do banco; aplicar migração no `web` ou no `worker`; pôr o tema, o `.env` ou chaves dentro da imagem; instalar `curl` na imagem só para o healthcheck (use `node dist/cli.js healthcheck`).

---

## 3. Variáveis de ambiente

A lista completa e os padrões ficam em `config.variables` do [blueprint de backend](../blueprint/blueprint-backend.yaml). O [`.env.example`](../../.env.example) documenta todas, com valores fictícios, e marca as que o código ainda não lê com a issue que as implementa. Hoje o `src/config.ts` lê `DATABASE_URL`, `PUBLIC_URL`, `PORT`, `LOG_LEVEL`, `THEME_DIR`, `SEARCH_TEXT_ENABLED`, `FEED_KEYS` (ou `FEED_KEYS_FILE`), `FEED_KEY_ACTIVE`, `FEED_ALLOW_PRIVATE`, `ADAPTER_ORIGINS`, `CONNECTION_APPROVAL`, `MARKETPLACE_NAME`, `MARKETPLACE_REGION_STATES`, `MARKETPLACE_REGION_CITIES`, `TRUST_PROXY`, `AUTH_MODE`, as `OIDC_*` (só com `AUTH_MODE=oidc`), `AUDIT_RETENTION_DAYS`, `FEED_TIMEOUT`, `FEED_MAX_RESPONSE_BYTES`, `FEED_MAX_OFFER_BYTES`, `FEED_READ_INTERVAL`, `FEED_CONCURRENCY`, `SITE_STALE_AFTER`, `SITE_STALE_RETIRE_AFTER`, `AVAILABILITY_MAX_AGE` (padrão `30d`, de `1d` a `365d`), `TOMBSTONE_RETENTION_DAYS`, `READ_LOG_RETENTION_DAYS`, `ROBOTS_DISALLOW_ALL`, `AGENT_SEARCH_ENABLED`, `AGENT_SEARCH_HOURLY_LIMIT`, `AGENT_SEARCH_ASSISTANT_URI`, `OPENAI_APPS_CHALLENGE_TOKEN`, `MEDIA_DIR` (padrão `./media`), `PHOTOS_MAX_PER_OFFER` (padrão 20) e `PHOTOS_MAX_BYTES` (padrão `20GB`) (as durações e os tamanhos com unidade: `30s`, `30m`, `72h`, `30d`, `20MB`, `256KB`). `SITE_STALE_AFTER` precisa ser pelo menos o dobro de `FEED_READ_INTERVAL`, e `SITE_STALE_RETIRE_AFTER`, maior que `SITE_STALE_AFTER`. `PUBLIC_URL` só aceita `http://` para `localhost`, `127.0.0.1` e domínios `.test`, e `FEED_ALLOW_PRIVATE=true` só é aceito com um desses `PUBLIC_URL`. O `web` confere `MARKETPLACE_REGION_*` contra a tabela do IBGE ao iniciar.

Só o Compose lê estas: `POSTGRES_USER`, `POSTGRES_PASSWORD` (obrigatória), `POSTGRES_DB`, `POSTGRES_SHARED_BUFFERS`, `VITRINE_IMAGE` e `WEB_PORT`.

| Grupo | Variáveis |
| --- | --- |
| Conexão dos sites ([ADR-008](../../docs/adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)) | `CONNECTION_APPROVAL`, `MARKETPLACE_NAME`, `MARKETPLACE_REGION_STATES`, `MARKETPLACE_REGION_CITIES` |
| Obrigatórias | `DATABASE_URL`, `PUBLIC_URL`, `FEED_KEYS` (ou `FEED_KEYS_FILE`), `FEED_KEY_ACTIVE` |
| Tema e busca | `THEME_DIR`, `SEARCH_TEXT_ENABLED` |
| Leitura do feed | `FEED_READ_INTERVAL`, `FEED_CONCURRENCY`, `FEED_TIMEOUT`, `FEED_MAX_RESPONSE_BYTES`, `FEED_MAX_OFFER_BYTES`, `FEED_ALLOW_PRIVATE` |
| Adaptadores ([ADR-017](../../docs/adr/adr-017-adaptadores-de-outros-formatos.md)) | `ADAPTER_ORIGINS` (padrão vazio, desligado); veja o [guia](../../docs/operacao/adaptadores.md) |
| Visibilidade e retenção | `SITE_STALE_AFTER`, `SITE_STALE_RETIRE_AFTER`, `AVAILABILITY_MAX_AGE`, `TOMBSTONE_RETENTION_DAYS`, `READ_LOG_RETENTION_DAYS`, `AUDIT_RETENTION_DAYS` |
| Rede e SEO | `TRUST_PROXY`, `ROBOTS_DISALLOW_ALL`, `PORT` |
| Fotos copiadas ([ADR-011](../../docs/adr/adr-011-copia-local-das-fotos.md)) | `MEDIA_DIR` (no Compose, `/media`), `PHOTOS_MAX_PER_OFFER`, `PHOTOS_MAX_BYTES` |
| Busca por agentes de IA ([ADR-015](../../docs/adr/adr-015-busca-por-agentes-de-ia.md)) | `AGENT_SEARCH_ENABLED` (padrão `false`), `AGENT_SEARCH_HOURLY_LIMIT` (padrão 1200, de 60 a 100000); para [publicar o plugin](../../docs/operacao/publicar-plugin.md), `AGENT_SEARCH_ASSISTANT_URI` e `OPENAI_APPS_CHALLENGE_TOKEN` |
| Autenticação ([ADR-007](../../docs/adr/adr-007-autenticacao-local-ou-oidc.md)) | `AUTH_MODE`; no modo `oidc`: `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET_FILE` (ou `OIDC_CLIENT_SECRET`), `OIDC_SCOPES`, `OIDC_LABEL`, `OIDC_ROLE_CLAIM`, `OIDC_ROLE_ADMIN`, `OIDC_ROLE_OPERATOR`, `OIDC_ALLOWED_DOMAIN`, `OIDC_MFA` |
| Diagnóstico | `LOG_LEVEL` |

**Faça:** gere a chave mestra com `node dist/cli.js generate-key` e guarde o backup dela longe do backup do banco; atrás de um proxy, ponha em `TRUST_PROXY` o endereço dele (no Compose com o perfil `proxy`, a faixa da rede do Compose), senão o limite por IP de `/conectar` vale para todos os visitantes juntos.

**Modo `oidc`:** o `web`, o `worker`, o `migrate` e o CLI leem a mesma configuração, então o arquivo de `OIDC_CLIENT_SECRET_FILE` (como o de `FEED_KEYS_FILE`) precisa estar montado em todos e ser legível pelo usuário `node` (uid 1000). O claim de `OIDC_ROLE_CLAIM` precisa estar no **ID token**: no Keycloak, ligue "Add to ID token" no mapeador de papéis. O provedor precisa ser alcançável pelo `web` e pelo navegador no mesmo endereço do emissor.

**Não faça:** versionar o `.env`; pôr em `ADAPTER_ORIGINS` um serviço que não seja um adaptador seu; publicar a porta de um adaptador; usar `FEED_ALLOW_PRIVATE=true` fora do ambiente local e dos testes; ligar `AGENT_SEARCH_ENABLED` antes de a política de privacidade e o termo de adesão em vigor (o publicado no painel ou, sem ele, o do tema) falarem dos agentes de IA.

---

## 4. Ambiente local

Pré-requisitos no host: **Docker** (Engine 24+ e Compose v2), **make** e **git**. Nada mais roda no host.

```sh
make up    # cria o .env se faltar, constrói a imagem, sobe db, migrate, web e worker e espera os healthchecks
```

A página inicial responde em `http://localhost:3000`. O passo a passo para quem contribui está no [guia de desenvolvimento](../../docs/desenvolvimento.md).

- O `compose.dev.yaml` constrói a imagem `vitrine-imobiliaria-aberta:dev` do código local, usa `PUBLIC_URL=http://localhost:3000`, `LOG_LEVEL=debug` e `shared_buffers` de 128 MB.
- Portas publicadas só em `127.0.0.1`.
- O banco de testes (`db-test`, sem volume) é separado do banco de desenvolvimento (`db`, volume `db-data`). Os dois ficam no projeto `vitrine-dev`.
- O contêiner `tools` (perfil `tools`) roda o Node.js 24 com o usuário do host e a pasta do projeto montada. Os alvos de qualidade rodam nele.
- O `.env` criado pelo `make` já traz uma chave mestra gerada na hora (`FEED_KEYS=k1:…` e `FEED_KEY_ACTIVE=k1`).
- Para ler um site local, use `FEED_ALLOW_PRIVATE=true`, só no ambiente local. Esse modo também aceita sites por `http` em `localhost`, `127.0.0.1`, `*.localhost` e `*.test` ([ADR-010](../../docs/adr/adr-010-sites-locais-por-http.md)). Depois de conectar o site em `/conectar`, o worker lê o feed na hora e depois a cada `FEED_READ_INTERVAL` (padrão `4h`, de `1m` a `6h`); `docker compose run --rm --no-deps web node dist/cli.js read-site <id ou origem do site>` lê uma vez, na hora, pelo mesmo código (#44). Para acompanhar, `make logs` mostra `feed gravado` ou `leitura do feed sem sucesso`, e o detalhe do site no painel mostra o histórico.
- Teste de ponta a ponta com uma **instalação real**: os dois lados precisam de `https` público (um túnel), porque a instalação só aceita endereço privado nos dublês de teste dela e busca o documento do cliente da vitrine pela internet ([ADR-008](../../docs/adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md), item 9). Os testes automáticos usam uma instalação simulada.

### Comandos

O [`Makefile`](../../Makefile) é a fonte única dos comandos. A variável `RUN` define onde os comandos de Node.js rodam: por padrão, `docker compose ... --profile tools run --rm tools`; no CI, vazia (`RUN=`).

| Alvo | Faz |
| --- | --- |
| `up`, `down`, `clean` | Sobe; para mantendo o banco; para e apaga os volumes |
| `logs`, `ps` | Logs e estado |
| `install` | `npm ci` (os demais alvos instalam sozinhos quando o `package-lock.json` muda) |
| `lint`, `format` | Biome (TypeScript e JSON) |
| `typecheck` | `tsc --noEmit` |
| `test` | Vitest com cobertura contra o `db-test` (`TEST_DATABASE_URL`) |
| `docs-check` | [`scripts/check-docs.ts`](../../scripts/check-docs.ts): links, âncoras, landing page e caminhos dos blueprints |
| `site-check` | `docs-check` e os testes da landing page ([seção 10](#10-landing-page)) |
| `check` | `lint`, `typecheck`, `test` e `docs-check` |
| `build`, `image` | `dist/` e a imagem `runtime` |
| `demo`, `demo-check` | Monta a imagem de demonstração; sobe e confere ([seção 9](#9-imagem-de-demonstração)) |
| `db-generate`, `ibge` | Migração a partir do schema; atualização de `data/ibge/` com a migração dos municípios |

### Armadilhas

- **`.env` ausente.** O `compose.yaml` exige o `.env` e `POSTGRES_PASSWORD`. Todo alvo do `make` cria o `.env` a partir do `.env.example` quando ele falta, inclusive os de qualidade, porque o `tools` está no mesmo projeto do Compose. Ao criar, o `make` gera a chave mestra.
- **`.env` antigo, sem `FEED_KEYS`.** A partir da #33, `web`, `worker` e `migrate` não iniciam sem a chave mestra. Gere uma com `docker compose run --rm --no-deps web node dist/cli.js generate-key` e ponha `FEED_KEYS=k1:…` e `FEED_KEY_ACTIVE=k1` no `.env`.
- **Senha do banco.** O PostgreSQL só lê `POSTGRES_PASSWORD` ao criar o volume. Trocar a senha depois exige `ALTER ROLE` ou `make clean`.
- **Pasta `./theme`.** Se ela não existir, o Docker a cria como `root`. O `make up` cria a pasta antes com o usuário do host. Ela fica fora do Git.
- **Pasta `./media`.** O `media-init` entrega a pasta ao uid 1000. Num host em que o seu usuário é outro, apagar o conteúdo dela pede `sudo`.
- **Healthcheck sem `curl`.** A imagem não tem `curl`; os healthchecks usam `node dist/cli.js healthcheck web|worker`. A primeira verificação roda 15 segundos depois do início, então o `make up --wait` leva pelo menos esse tempo.
- **Biome e documentação.** O Biome só confere TypeScript e JSON. Não rode outro formatador sobre os Markdown e YAML da documentação.
- **`docs-check` e seções `implemented`.** Um item de `layout` ou `expected` numa seção `implemented` precisa existir no repositório. Marque com `(planned: #N)` o que ainda não existe.

---

## 5. CI

O workflow [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) roda em PR para `develop`, para `main` e para `wip/**` (branches de épico), em push para `develop` e nas tags `v*`. O `GITHUB_TOKEN` só tem `contents: read`, menos nos jobs de publicação (`publish`, `demo-build` e `demo-publish`), e as ações são fixadas por SHA.

| Job | Passos |
| --- | --- |
| `checks` | `npm ci`, `make lint`, `make typecheck`, `make docs-check` |
| `test` | Serviço `postgres:18`, `npm ci`, `make test` (cobertura com metas) |
| `image` | `make up` (build da imagem, migrações, web e worker saudáveis), `curl` em `/` e `/healthz`, escrita na pasta das fotos pelo `worker` e não pelo `web`, `make clean` |
| `demo` | Só em PR: `make demo` e `make demo-check`, em amd64 e arm64, cada um no próprio runner, sem publicar ([seção 9](#9-imagem-de-demonstração)) |
| `publish` | Só em push, depois de `checks`, `test` e `image`: publica a imagem ([seção 6](#6-publicação-de-versões)) |
| `demo-build` | Só nas tags `v*`, depois de `publish`, em amd64 e arm64: monta a demonstração, confere e a envia sem tag |
| `demo-publish` | Só nas tags `v*`, depois de `demo-build`: junta as duas arquiteturas e aplica as tags |

A landing page tem o próprio workflow, o `pages.yml` ([seção 10](#10-landing-page)), e as releases também, o `release-please.yml` ([seção 6](#como-sai-uma-release)).

Metas de cobertura ([`vitest.config.ts`](../../vitest.config.ts)): 70% de linhas, funções, instruções e ramos no geral; 90% (85% de ramos) em `src/crypto/`, `src/net/`, `src/feed/`, `src/photos/`, `src/auth/`, `src/authz/` e `src/sites/`. Os arquivos de entrada (`web.ts`, `worker.ts`, `cli.ts`) ficam fora da conta e são exercitados pelo job `image`.

**Faça:** chame no CI os mesmos alvos do `Makefile`; fixe as ações do GitHub por SHA; dê ao `GITHUB_TOKEN` só as permissões de que cada job precisa.
**Não faça:** pular testes de integração no CI por falta de banco: o job sobe um serviço `postgres:18`.

---

## 6. Publicação de versões

### Imagem

O job `publish` do CI publica `ghcr.io/angelojrp/vitrine-imobiliaria-aberta` para `linux/amd64` e `linux/arm64`, só depois de `checks`, `test` e `image` passarem. Um PR, inclusive de fork, nunca publica.

| Quando | Tag fixa | Tags móveis |
| --- | --- | --- |
| Push no `develop` | `sha-<commit completo>` | `develop` |
| Tag `v1.2.3` do git | `1.2.3` | `1.2`, `1` e `latest` |
| Tag de pré-lançamento, como `v1.2.3-rc.1` | `1.2.3-rc.1` | Nenhuma |

- As tags saem de [`scripts/image-tags.ts`](../../scripts/image-tags.ts). Uma tag móvel não volta para trás: publicar a `1.2.4` depois da `1.3.0` só move a `1.2`. Para isso valer com pushes seguidos, o job `publish` roda uma execução por vez, em fila.
- Antes da `1.0.0` não existe a tag `0`, porque uma versão menor ainda pode ser incompatível.
- As tags móveis só mudam depois de a imagem iniciar nas duas arquiteturas.

A tag de versão vem do Release Please: veja [Como sai uma release](#como-sai-uma-release).

Na primeira publicação, confira nas configurações do pacote no GitHub se ele está **público**. Enquanto for privado, o `docker pull` sem login falha. Para conferir, sem login no registro:

```sh
docker logout ghcr.io
docker pull --platform linux/amd64 ghcr.io/angelojrp/vitrine-imobiliaria-aberta:latest
docker pull --platform linux/arm64 ghcr.io/angelojrp/vitrine-imobiliaria-aberta:latest
```

**Faça:** em produção, fixe a versão em `VITRINE_IMAGE`; use `develop` e `sha-<commit>` só para testes.
**Não faça:** mover ou reaproveitar uma tag `v*` já publicada (corrija com uma versão nova); dar `packages: write` a um job que não publica.

### Imagem de demonstração

A demonstração é publicada **só quando sai uma release**. Na tag `v*`, depois do `publish`, o CI publica `ghcr.io/angelojrp/vitrine-imobiliaria-aberta-demo` com as mesmas tags de versão da tabela acima. Um push no `develop` não a publica; nos PRs, o job `demo` a monta e confere, sem publicar. A tag `develop` dela é anterior à primeira versão e não muda mais.

1. O `demo-build` monta a demonstração a partir do digest que o `publish` acabou de publicar, num runner de cada arquitetura. A montagem inicia o MariaDB, que falha sob QEMU.
2. `make demo-check` sobe a imagem e confere as ofertas dos três anunciantes. Só depois as camadas conferidas vão para o registro, ainda sem tag.
3. O `demo-publish` espera as duas arquiteturas e aplica a tag fixa e, por último, as móveis.

Se algo falhar, a execução fica vermelha, as tags da demonstração continuam na versão anterior e a imagem de produção já está publicada. Corrija e use *Re-run failed jobs*; uma falha na própria receita pede um commit novo.

Na primeira publicação, torne este pacote **público** também e confira, sem login no registro, o comando do [roteiro de avaliação](../../docs/avaliacao.md).

### Como sai uma release

As mudanças se acumulam no `develop`, e **só sai release quando o mantenedor decide**, levando o `develop` para a `main`. É o mesmo modelo do projeto Imobiliária Aberta. Um merge no `develop` não abre PR de release nem muda a versão: só publica a imagem de produção com as tags de teste `develop` e `sha-<commit>`.

O workflow [`release-please.yml`](../../.github/workflows/release-please.yml) roda a cada push na `main`, só no repositório original. A configuração fica em [`release-please-config.json`](../../release-please-config.json), e a última versão lançada, em [`.release-please-manifest.json`](../../.release-please-manifest.json).

1. **Para lançar**, o mantenedor abre um PR do `develop` para a `main` e o mescla com o CI verde: `gh pr create --base main --head develop --title "release: develop -> main"`.
2. O workflow abre o **PR de release** na `main`, com a versão nova em `package.json`, `package-lock.json` e no manifesto e a entrada do `CHANGELOG.md`. O CI roda nele.
3. O mantenedor confere a versão e as notas e mescla o PR de release. O workflow cria a tag `vX.Y.Z` e a release do GitHub.
4. A tag dispara o `ci.yml`, que publica as duas imagens com as tags da tabela acima.
5. O workflow abre o PR de **back-merge**, da `main` para o `develop`, que leva de volta as versões e o `CHANGELOG.md`. O mantenedor o mescla antes da próxima release.

**Mescle os três PRs com merge commit, nunca com squash nem rebase.** Sem isso, a `main` e o `develop` divergem, e o PR seguinte para a `main` tem conflito. Um agente não mescla nenhum dos três.

O número sai dos commits:

| Commit desde a última versão | Antes da `1.0.0` | Depois |
| --- | --- | --- |
| `fix` e outros tipos visíveis no `CHANGELOG.md` | `0.1.0` → `0.1.1` | `1.2.0` → `1.2.1` |
| `feat` | `0.1.0` → `0.2.0` | `1.2.0` → `1.3.0` |
| Incompatível (`feat!:` ou rodapé `BREAKING CHANGE:`) | `0.1.0` → `0.2.0` | `1.2.0` → `2.0.0` |

- Só `feat`, `fix`, `perf`, `revert` e mudanças incompatíveis entram no `CHANGELOG.md`. Se só houver `docs`, `ci`, `chore`, `test`, `refactor`, `build` ou `style` desde a última versão, o PR de release não é aberto.
- A primeira versão é a `0.1.0`, por `initial-version`, que só vale enquanto não há release. Não use `release-as` na configuração: ele prende todas as versões seguintes.
- Para escolher um número, como na passagem para a `1.0.0`, leve ao `develop` um commit com o rodapé `Release-As: 1.0.0` antes de abrir o PR para a `main`. Ele vale só para aquela release.
- **Itens repetidos:** o Release Please lê os commits de dentro dos épicos e também o título do PR, que o GitHub põe no corpo do commit de merge. Quando os dois são iguais, o item aparece duas vezes nas notas. É esperado.

#### O secret `RELEASE_PLEASE_TOKEN`

O workflow usa um token próprio. Com o `GITHUB_TOKEN` do Actions, o PR de release não rodaria o CI e a tag não dispararia a publicação das imagens.

Para **criar ou renovar** (mantenedor):

1. No GitHub, em *Settings → Developer settings → Fine-grained tokens*, gere um token com acesso **só a este repositório** e, em *Repository permissions*, *Contents*, *Pull requests* e *Issues* em **Read and write**. Nenhuma outra permissão além de *Metadata*, que o GitHub inclui sozinho.
2. Anote a data de expiração e renove antes dela.
3. Grave o valor em *Settings → Secrets and variables → Actions* do repositório, com o nome `RELEASE_PLEASE_TOKEN`, ou rode `gh secret set RELEASE_PLEASE_TOKEN`, que pede o valor sem exibi-lo. O valor nunca vai para issue, PR, commit ou log.
4. Rode de novo a última execução do workflow *Release* e revogue o token antigo.

Sem o secret, ou com ele vencido, a execução do *Release* fica vermelha. O CI e a publicação da tag `develop` não dependem dele.

#### Se algo falhar depois de mesclar o PR de release

| O que aconteceu | O que fazer |
| --- | --- |
| A tag não foi criada | Corrija a causa (em geral, o token) e rode de novo a execução do *Release*. O PR mesclado continua com a etiqueta `autorelease: pending`, e a execução o retoma |
| O PR de back-merge não foi aberto | Rode de novo só esse job, ou abra o PR: `gh pr create --base develop --head main` |
| A tag existe, e o `ci.yml` falhou por algo passageiro (rede, registro) | Na execução da tag, use *Re-run failed jobs* |
| A tag existe, e a falha está no código ou na receita | Mescle o back-merge, corrija no `develop` com um commit `fix` e faça outra release: a correção sai numa versão nova. Avise na release com falha que a imagem dela não foi publicada |
| A imagem de produção saiu, e a de demonstração falhou | Veja [Imagem de demonstração](#imagem-de-demonstração) |

**Não faça:** criar uma tag `vX.Y.Z` à mão; mover, apagar ou recriar uma tag já publicada; editar a versão no `package.json` ou no manifesto fora do PR de release.

### Demais artefatos *(planned)*

- Cada versão publica o `compose.yaml` e o `.env.example`, com notas que têm as seções de segurança, migrações, configuração e **templates do tema que mudaram** ([ADR-006](../../docs/adr/adr-006-contrato-do-tema.md)).
- Uma mudança incompatível da API do tema exige versão maior da vitrine. O commit dela leva `!` ou `BREAKING CHANGE:`, para o Release Please subir a versão.

---

## 7. Operação *(planned: #11)*

| Tarefa | Como |
| --- | --- |
| Primeiro acesso | `node dist/cli.js create-admin <usuario>` e ativação pelo link ([ADR-002](../../docs/adr/adr-002-autenticacao-e-papeis-do-painel.md)) |
| Recuperação | `node dist/cli.js reset-access <usuario>` |
| Modo de autenticação | `AUTH_MODE=local` (padrão) ou `oidc`, com o cliente cadastrado no IdP e retorno em `PUBLIC_URL/painel/oidc/retorno` ([ADR-007](../../docs/adr/adr-007-autenticacao-local-ou-oidc.md)) |
| IdP fora do ar (modo `oidc`) | `AUTH_MODE=local`, reiniciar o `web`, `reset-access <usuario>`; voltar para `oidc` depois do incidente |
| Backup do banco | `pg_dump` em formato custom, diário, fora do servidor, mantido por no máximo 30 dias ([ADR-003](../../docs/adr/adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md)) |
| Fotos *(#81, [guia](../../docs/operacao/fotos.md))* | Cerca de 1,3 GB para cada mil ofertas com 10 fotos, até `PHOTOS_MAX_BYTES` (padrão 20 GB). O backup de `./media` é opcional: depois de restaurar só o banco, o worker baixa as fotos de novo ([ADR-011](../../docs/adr/adr-011-copia-local-das-fotos.md)) |
| Backup da chave mestra | Separado do banco. Sem ela, as chaves do feed e os segredos TOTP ficam ilegíveis, e os corretores autorizam a conexão de novo |
| Conexão dos sites | `PUBLIC_URL` em `https` público; `CONNECTION_APPROVAL=manual` (padrão) para moderar; `TRUST_PROXY` correto atrás de proxy, senão o limite por IP de `/conectar`, do aviso de mudança (`/api/conexoes/avisos`) e da busca por agentes (`/mcp`) atinge todos ([ADR-008](../../docs/adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)) |
| Atualização | Backup, troca da tag, `docker compose pull && docker compose up -d`, conferir o aviso de tema incompatível |
| Rotação da chave mestra | Nova chave em `FEED_KEYS`, `FEED_KEY_ACTIVE`, reiniciar, `reencrypt-keys`, retirar a antiga, reiniciar |
| Versão maior do PostgreSQL | Só com nota de versão, por dump e restauração |
| Restringir o painel | Opcional, por IP no proxy reverso, para `/painel` |

---

## 8. Checklist de segurança

Use este checklist em todo PR que toque a imagem, o Compose, o CI, a publicação ou o guia de operação.

- [ ] Nenhum segredo no repositório, na imagem ou no log do CI. O `.env.example` só tem valores fictícios.
- [ ] Nenhum arquivo de produção usa `CONNECTION_APPROVAL=auto` sem aviso no guia, e `/conectar`, `/api/conexoes/status`, `/api/conexoes/avisos` e `/api/v1` têm limite de pedidos no proxy ou na aplicação.
- [ ] `AGENT_SEARCH_ENABLED` vem desligada no `.env.example` e no Compose, e o guia diz o que fazer antes de ligar ([ADR-015](../../docs/adr/adr-015-busca-por-agentes-de-ia.md)).
- [ ] O segredo do cliente OIDC é lido por arquivo (`OIDC_CLIENT_SECRET_FILE`) nos exemplos de produção.
- [ ] A imagem roda como usuário sem privilégios e só com dependências de execução.
- [ ] A porta do banco não é publicada. A do `web` é publicada só em `127.0.0.1` sem o perfil `proxy`.
- [ ] `web`, `worker` e `migrate` mantêm `read_only`, `cap_drop: [ALL]` e `no-new-privileges`.
- [ ] O tema é montado somente leitura e só no `web`.
- [ ] A pasta das fotos tem escrita só no `worker`; no `web`, é somente leitura. O `media-init` roda sem rede e só com `CHOWN`.
- [ ] As ações do GitHub estão fixadas por SHA, e o `GITHUB_TOKEN` tem permissões mínimas.
- [ ] O `RELEASE_PLEASE_TOKEN` só é usado no `release-please.yml`, que nunca roda em PR, e só tem acesso a este repositório.
- [ ] `FEED_ALLOW_PRIVATE` não aparece ligado em nenhum arquivo de produção (só na imagem de demonstração).
- [ ] Nada de `demo/` entra em `src/`, em `templates/` ou na imagem de produção, e a demonstração continua recusando endereço público.
- [ ] A rotação de logs está ativa, e o guia recomenda rotação curta no proxy (ADR-003).
- [ ] O guia trata o backup da chave mestra como obrigatório e separado do banco.

---

## 9. Imagem de demonstração

A imagem `vitrine-imobiliaria-aberta-demo` deixa quem quer montar uma vitrine avaliar o conjunto na própria máquina: a vitrine, o painel do operador e três imobiliárias fictícias já conectadas, num contêiner só. A receita fica em [`demo/`](../../demo/Dockerfile), separada da imagem de produção. Quem avalia usa a imagem publicada ([seção 6](#imagem-de-demonstração)) e segue o [roteiro de avaliação](../../docs/avaliacao.md). Para mexer na receita:

```sh
make demo                                                                                  # monta
docker run --rm -p 127.0.0.1:3000-3003:3000-3003 vitrine-imobiliaria-aberta-demo:dev       # abre em http://localhost:3000
make demo-check                                                                            # confere, sem publicar portas
```

As portas precisam ser 3000 a 3003, porque os links e as fotos apontam para elas.

| Porta | Serviço | Painel |
| --- | --- | --- |
| 3000 | Vitrine (`web`; o `worker` lê os feeds a cada minuto) | `/demonstracao/operador` |
| 3001 | Imobiliária Exemplo, em Cidade Exemplo | `/demonstracao` |
| 3002 | Litoral Modelo Imóveis, em Porto Modelo | `/demonstracao` |
| 3003 | Serra Fictícia Imóveis, em Vila Fictícia | `/demonstracao` |

O PostgreSQL da vitrine e o MariaDB das três imobiliárias rodam no mesmo contêiner, sem porta publicada. O conjunto funciona com 2 GB de memória. O `make demo-check` termina mostrando o tamanho, a memória e o tempo até ficar pronta: se mudarem muito, atualize o roteiro.

### Como é montada

1. A base é a imagem de produção (`VITRINE_IMAGE`), sem mudanças. Da Imobiliária Aberta vêm a imagem publicada, fixada por digest, e a pasta `demo/` do repositório dela, no commit da mesma versão.
2. [`build.ts`](../../demo/build.ts) faz uma cópia da aplicação por imobiliária, com os imóveis que [`sites.ts`](../../demo/sites.ts) dá a cada uma, e ajusta o que a Imobiliária Aberta ainda não deixa configurar (abaixo).
3. [`prepare.sh`](../../demo/prepare.sh) cria os bancos, cadastra os municípios fictícios, carrega os dados e conecta as três. A montagem falha se alguma não conectar ou não tiver ofertas.

A cada início, [`start.sh`](../../demo/start.sh) recarrega os dados com as datas contadas de hoje, troca todas as chaves e lê os três feeds antes de abrir a vitrine. Se um serviço parar, o contêiner termina e mostra qual foi, o processador, a memória e o fim do log dele.

A conexão segue o contrato do protocolo ([`connect.ts`](../../demo/connect.ts)): descobre a instalação pelos metadados, emite a chave pela função da Imobiliária Aberta e a guarda cifrada pela da vitrine. Só a tela de autorização é pulada, porque a Imobiliária Aberta não aceita um marketplace em `localhost`. Por isso, o aviso imediato de mudança e a consulta de status não funcionam na demonstração.

### Ajustes no código compilado da Imobiliária Aberta

Cada trecho precisa existir exatamente uma vez. Se uma versão nova mudar algum, a montagem falha.

| Arquivo de `dist/` | Ajuste | Por quê |
| --- | --- | --- |
| `demo/restore.js` | Município próprio | Três cidades fictícias |
| `demo/restore.js` | A restauração de 2 em 2 horas não apaga as conexões | Sem isso, a vitrine perde o acesso ao feed |
| `demo/sample.js` | Contatos, visitas e números citam imóveis da própria imobiliária | O movimento fictício original cita imóveis que só a primeira tem |
| `auth/auth.js`, `app.js` | Prefixo próprio nos cookies | `localhost` divide os cookies entre as portas, e entrar num painel encerraria a sessão do outro |
| `routes/demo.js` | Nome da imobiliária na entrada do painel | O texto é fixo no código |

**Para trocar a versão da Imobiliária Aberta:** mude no `demo/Dockerfile` a tag, o digest e o commit juntos, rode `make demo demo-check` e corrija os ajustes que a montagem acusar. Se os nomes de telas, botões ou imóveis mudarem, atualize o [roteiro](../../docs/avaliacao.md).

**Faça:** ponha tudo o que for só da demonstração em `demo/`; use `make demo-check` depois de mexer na conexão, na leitura do feed, nas sessões ou no layout do painel, porque `demo/` usa essas partes de `src/`.
**Não faça:** levar o atalho do operador para `src/`; publicar a demonstração por túnel ou proxy, porque os painéis abrem sem senha (ela recusa outro `PUBLIC_URL` e todo pedido cujo `Host` não seja local); tirar `--innodb-buffer-pool-size-max` e `--innodb-use-native-aio=OFF` do MariaDB, que sem eles é encerrado sob emulação num Mac.

---

## 10. Landing page

A pasta [`site/`](../../site/index.html) é a página que apresenta a vitrine a quem quer montar a sua, em <https://angelojrp.github.io/vitrine-imobiliaria-aberta/>. É um HTML só, sem JavaScript e sem etapa de montagem. Ela usa a identidade do projeto Imobiliária Aberta, que não vale para o tema padrão nem para o painel.

```sh
make site-check                          # links, contraste, CSP, metadados, comando e capturas
python3 -m http.server -d site 8080      # abre em http://localhost:8080
```

| Arquivo | De onde vem |
| --- | --- |
| `tokens.css`, `landing.css`, `favicon.*`, `brand/`, `fonts/`, `icons/` | Cópia fiel da Imobiliária Aberta, na versão registrada no [`NOTICE`](../../NOTICE). Não edite aqui |
| `vitrine.css` | Só o que esta página acrescenta |
| `img/` | Capturas da demonstração. `busca`, `oferta` e `painel` são iguais às de `docs/imagens/`; as duas de celular são recortes de `docs/imagens/celular.webp` |
| `og-image.png` | Imagem de compartilhamento, 1200 × 630 |

**Publicação:** o [`pages.yml`](../../.github/workflows/pages.yml) confere a página em todo PR que muda `site/` e publica a cada push no `develop` que muda a pasta. Para publicar de novo, acione o workflow à mão na branch `develop`.

**Preparação, uma vez só (mantenedor):** em **Settings › Pages**, escolha a fonte **GitHub Actions**. Enquanto isso não for feito, o job `publish` falha. Depois da primeira publicação, ponha o endereço no campo **Website** da página do repositório.

**Para atualizar a identidade:** copie os arquivos da versão nova da Imobiliária Aberta, atualize o commit e a versão no `NOTICE`, rode `make site-check` e confira a página.

### Checklist antes de mexer na página

- [ ] O texto descreve só o que já existe. Ao publicar o guia de instalação (#11) ou a primeira versão, atualize a abertura, **Instalar** e as perguntas.
- [ ] Captura nova só da demonstração, com a legenda de dados fictícios, trocada também em `docs/imagens/`.
- [ ] Nenhum script, formulário, `style=` ou recurso de outro domínio. A CSP continua restritiva.
- [ ] Cor e medida só por token, e par novo de texto e fundo em `test/site.test.ts`.
- [ ] Página conferida em 360 px e 1280 px e só com o teclado.

---

## 11. Piloto da busca por agentes

Para conferir a busca numa conversa real ([#89](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/89), [ADR-015](../../docs/adr/adr-015-busca-por-agentes-de-ia.md), item 3), use duas instalações só com dados fictícios, as duas em `https` público:

- uma **vitrine de teste**, com banco próprio, tema com política de privacidade e termo, e `AGENT_SEARCH_ENABLED=true`;
- uma **instalação de teste da Imobiliária Aberta** v0.13.0 ou superior, com a [carga do piloto](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.13.0/architecture/handbook/handbook-infra.md#instalação-de-teste-com-marketplace-296). A demonstração pública dela não autoriza marketplaces.

### Preparar

1. Suba a vitrine e, **antes de conectar o site**, grave os municípios fictícios no banco dela. A tabela do IBGE que o projeto distribui não muda.

   ```sh
   docker compose exec -T db psql -U vitrine -d vitrine -v ON_ERROR_STOP=1 < demo/municipalities.sql
   ```

   A busca por agentes procura a localidade no texto do feed e acha a oferta mesmo sem isso. Sem o município, faltam o filtro e as páginas por município, e o painel avisa "Município não encontrado".

2. Faça a carga do piloto na instalação, conecte o site por `/conectar`, autorize com a conta do dono e aprove no painel da vitrine. O consentimento precisa dizer que o marketplace responde a agentes de IA.
3. Espere as três ofertas, com as fotos copiadas. Uma delas, o aluguel do apartamento de 2 quartos (R$ 1.800), fica oculta dos agentes.
4. No ChatGPT, conecte `PUBLIC_URL/mcp` como plugin privado, sem autenticação ([como conectar](https://developers.openai.com/plugins/deploy/connect-chatgpt)).

### Perguntar e conferir

Uma conversa nova por pergunta. Escreva "Cidade Exemplo", sem a UF: `EX` não é uma UF, o filtro `state` a recusa, e a localidade não casa com "Cidade Exemplo (EX)".

| Caso | Pergunta | Esperado |
| --- | --- | --- |
| Compra | Quero comprar um apartamento com pelo menos 2 quartos na Cidade Exemplo por até R$ 320 mil. | "Apartamento de 2 quartos com varanda", R$ 310.000, com anunciante e link que abre a oferta original |
| Sem resultado | A mesma, por até R$ 100 mil. | Nada encontrado, sem parecer falha |
| Aluguel | Quanto custa por mês alugar um apartamento de 1 quarto na Cidade Exemplo, com taxas? | R$ 1.100 de aluguel, R$ 210 de condomínio e R$ 35 de IPTU: R$ 1.345 por mês |
| Oferta oculta | Quero alugar um apartamento de 2 quartos na Cidade Exemplo. | A oferta de R$ 1.800 não aparece na conversa e aparece em `/busca` |
| Fonte sem leitura | A de compra, depois do passo abaixo. | A conversa informa a limitação, sem dizer que não há imóveis |

Para o último caso, sem esperar 24 horas, pare o worker e envelheça as leituras. **Só no banco do piloto:**

```sh
docker compose stop worker
docker compose exec -T db psql -U vitrine -d vitrine -c \
  "update site_connections set last_success_at = now() - interval '25 hours'; update offers set confirmed_at = now() - interval '25 hours';"
```

Depois, `docker compose start worker` e peça uma leitura com `docker compose exec worker node dist/cli.js read-site <endereço do site>`.

### Cards na conversa

Os cards ([ADR-016](../../docs/adr/adr-016-cards-das-ofertas-na-conversa.md)) aparecem junto da resposta, nas mesmas perguntas. Depois de atualizar a vitrine, atualize o plugin no ChatGPT, para ele ler a ferramenta de novo. Confira no **computador** e no **celular** ([#91](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/91)):

| O que fazer | Esperado |
| --- | --- |
| A pergunta de compra | Um card, com foto, preço total, anunciante e **Ver anúncio original**, que abre a oferta no site dele |
| Uma pergunta com várias ofertas | Preço e anunciante em cada card; acima de quatro, **Mostrar mais** |
| A pergunta sem resultado | Nenhum card |
| A da fonte sem leitura | O aviso de cobertura parcial |
| Só pelo teclado, no computador | Tab chega a cada botão, com o foco visível, e Enter abre |
| Celular | Uma coluna, sem rolagem para os lados |

### Dois anunciantes

Para conferir a busca com ofertas de dois sites ([#90](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/90)), conecte uma **segunda instalação**, com endereço, banco, conta do dono e autorização próprios, e a mesma carga. A carga dá às duas o mesmo nome e os mesmos imóveis. Na segunda, antes de conectar, troque o nome e o CRECI (**Configurações > Identidade do site**) por dados fictícios e baixe o preço do apartamento à venda para R$ 295.000.

| Passo | O que fazer | Perguntar | Esperado |
| --- | --- | --- | --- |
| 1 | As duas conectadas e lidas | A de compra, até R$ 320 mil | As duas ofertas, cada uma com o anunciante e o link do próprio domínio |
| 2 | Parar a segunda instalação e envelhecer só as leituras dela | A de compra, até R$ 320 mil e até R$ 300 mil | A oferta da primeira e depois nenhuma, sempre com o aviso de cobertura parcial |
| 3 | Religar a segunda e pedir uma leitura | A de compra | As duas, sem aviso |
| 4 | Na segunda, desligar a conexão no painel e pedir uma leitura, que recebe `401` | A de compra | Só a oferta da primeira, sem aviso |
| 5 | Conectar a segunda de novo e esperar a leitura | A de compra | As duas outra vez |

Para envelhecer só um site, com o worker ligado:

```sh
docker compose exec -T db psql -U vitrine -d vitrine -c \
  "update site_connections set last_success_at = now() - interval '25 hours' where base_url = '<endereço do segundo site>';
   update offers set confirmed_at = now() - interval '25 hours' where site_id = (select id from site_connections where base_url = '<endereço do segundo site>');"
```

Nas primeiras 24 horas de uma falha, as ofertas continuam saindo, sem aviso, mesmo com o site fora do ar. Sem o pedido de leitura do passo 4, elas saem da busca só na leitura seguinte (`FEED_READ_INTERVAL`).

### Registrar e desligar

- Anote, fora do repositório: versões, data, pergunta, filtros que o ChatGPT mostra ter enviado, resposta e link conferido. A vitrine não grava os filtros, então eles só aparecem do lado do assistente. Nada de credenciais.
- Ao terminar, desligue a busca (`AGENT_SEARCH_ENABLED=false`), revogue a conexão e tire as duas instalações do ar.
