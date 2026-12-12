# Guia de desenvolvimento

Como rodar a vitrine na sua máquina, testar e contribuir com código. As regras de arquitetura ficam nos [handbooks](../architecture/handbook/README.md): leia o do escopo da sua tarefa antes de codificar.

## Pré-requisitos

Só três ferramentas no host:

- **Docker** Engine 24+ com o Docker Compose v2;
- **make**;
- **git**.

O Node.js 24 roda dentro do contêiner `tools`. Se você preferir usar o Node.js do host, rode `nvm use` (há um `.nvmrc`) e passe `RUN=` aos alvos, como faz o CI.

## Subir o ambiente

```sh
git clone https://github.com/angelojrp/vitrine-imobiliaria-aberta.git
cd vitrine-imobiliaria-aberta
make up
```

O `make up`:

1. cria o `.env` a partir do `.env.example`, se ele não existir;
2. constrói a imagem da aplicação a partir do código local (`vitrine-imobiliaria-aberta:dev`);
3. sobe o `db` (PostgreSQL 18), roda o `migrate` (execução única) e, depois dele, o `web` e o `worker`;
4. espera os healthchecks passarem.

A página inicial abre em <http://localhost:3000> e a saúde em <http://localhost:3000/healthz>. A porta fica só em `127.0.0.1`; mude com `WEB_PORT` no `.env`.

Depois de mudar o código, rode `make up` de novo: ele reconstrói a imagem e recria os serviços alterados.

### Entrar no painel

O painel fica em <http://localhost:3000/painel>. Crie o primeiro admin pelo CLI, dentro do serviço `web` (que já usa `PUBLIC_URL=http://localhost:3000`):

```sh
docker compose -f compose.yaml -f compose.dev.yaml exec web node dist/cli.js create-admin admin
```

O comando imprime um link de ativação de uso único, válido por 24 horas. Abra o link, defina a senha (de 12 a 128 caracteres) e leia o QR code com um aplicativo autenticador (TOTP). Depois entre em `/painel/entrar` com o usuário, a senha e o código. Se perder o acesso, `reset-access admin` gera um link novo. A [ADR-002](adr/adr-002-autenticacao-e-papeis-do-painel.md) explica os papéis e as regras.

## Comandos

| Comando | O que faz |
| --- | --- |
| `make up` | Sobe o ambiente local |
| `make down` | Para o ambiente, mantendo o banco |
| `make clean` | Para o ambiente e apaga o banco de desenvolvimento |
| `make logs` / `make ps` | Logs e estado dos serviços |
| `make install` | Reinstala as dependências (`npm ci` no contêiner `tools`); os alvos abaixo já instalam quando faltam ou quando o `package-lock.json` muda |
| `make lint` / `make format` | Biome: confere ou corrige lint e formatação |
| `make typecheck` | `tsc --noEmit` |
| `make test` | Vitest com cobertura, contra o banco de testes `db-test` |
| `make docs-check` | Links relativos e âncoras dos Markdown e caminhos citados nos blueprints |
| `make check` | `lint`, `typecheck`, `test` e `docs-check`, como no CI |
| `make build` | Compila para `dist/` |
| `make image` | Constrói só a imagem |
| `make db-generate` | Gera a migração SQL a partir do schema Drizzle |
| `make ibge` | Atualiza `data/ibge/` e gera a migração dos municípios ([ADR-005](adr/adr-005-municipios-pela-tabela-do-ibge.md)) |

`make help` lista todos os alvos.

## Testes

- Os testes ficam em `test/` e usam o Vitest. As rotas são testadas com `fastify.inject()` sobre `buildApp()`.
- O banco de testes é o serviço `db-test`, separado do banco de desenvolvimento e sem volume: cada arquivo de teste que usa o banco apaga o schema e aplica as migrações do zero.
- A cobertura mínima é de 70% no geral e de 90% nos módulos de cifragem, SSRF, leitura do feed, autenticação e autorização. O CI falha abaixo disso.
- Use dados fictícios: domínios `example.com` ou `.test`, nomes e telefones inventados.

## Banco e migrações

1. Altere o schema em `src/db/schema.ts`.
2. Rode `make db-generate` e **revise o SQL** gerado em `drizzle/`.
3. Para SQL que o Drizzle não gera (extensões, dados), use `npx drizzle-kit generate --custom --name <nome>` dentro do `tools` e escreva o SQL no arquivo criado.

Só o serviço `migrate` aplica migrações (`node dist/cli.js migrate`). O `web` e o `worker` nunca migram.

## Conexão dos sites

A vitrine conecta os sites pelo [protocolo de marketplace v1](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.10.0/docs/api/marketplace/README.md) ([ADR-008](adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)). Os testes automáticos usam uma instalação simulada (`test/helpers/mock-installation.ts`) e não precisam de rede.

Para abrir `/conectar` no ambiente local, o tema precisa da política de privacidade, do termo de adesão e da versão do termo. O tema de exemplo traz os três:

```sh
cp -r docs/exemplos/tema/. theme/
make up
```

Sem eles, `/conectar` diz que a conexão está indisponível e o log do `web` lista o que falta.

### Teste manual com uma instalação real

Uma instalação real da Imobiliária Aberta (v0.10.0 ou superior, com o feed v2; `/conectar` recusa as anteriores) só conversa com a vitrine por `https` público, nos dois sentidos: ela busca o documento do cliente da vitrine (`/oauth/client.json`) pela internet e recusa endereços privados fora dos dublês de teste dela. Por isso o teste de ponta a ponta usa um **túnel `https`**, qualquer serviço que publique um endereço `https` público para uma porta local.

1. Abra um túnel `https` para a porta do `web` (`WEB_PORT`, padrão 3000) e anote o endereço, por exemplo `https://vitrine-teste.example.net`.
2. No `.env`, ponha `DEV_PUBLIC_URL=https://vitrine-teste.example.net`. O `compose.dev.yaml` usa esse valor como `PUBLIC_URL` do `web` e do `worker`.
3. Copie o tema de exemplo para `theme/` (acima) e rode `make up`. Confira o documento do cliente em `https://vitrine-teste.example.net/oauth/client.json`.
4. A instalação também precisa de um endereço `https` público: um servidor de testes ou outro túnel. Não use `FEED_ALLOW_PRIVATE`: com os dois lados públicos, ele não é necessário, e a vitrine só o aceita com `PUBLIC_URL` local.
5. Comece pela vitrine, em `https://vitrine-teste.example.net/conectar`, informando o endereço da instalação, ou pelo painel da instalação, informando o endereço da vitrine (a instalação lê `/.well-known/imobiliaria-aberta` e volta para `/conectar?site=...`).
6. Entre como dono na instalação, autorize e confira a página de retorno ("Site conectado").
7. Confira no banco que a chave está cifrada e o `connection_token` só como hash:

   ```sh
   docker compose -f compose.yaml -f compose.dev.yaml exec db \
     psql -U vitrine -d vitrine -c "select base_url, status, key_last4, left(key_ciphertext, 8) from site_connections"
   ```

8. Autorize de novo para testar a reconexão: a linha continua a mesma, com `key_version` maior e o `feed_endpoint` dos metadados atuais.
9. No painel da vitrine, em `/painel/sites`, abra o site e aprove. No painel da instalação, peça "Verificar agora": o status passa a "Aprovado". Suspenda com uma mensagem e confira que a instalação mostra o texto.
10. Leia o feed uma vez e grave as ofertas (#44). O comando aceita o id do site ou a origem dele, respeita a leitura em andamento e imprime só o resumo, com as páginas lidas:

    ```sh
    docker compose -f compose.yaml -f compose.dev.yaml exec web node dist/cli.js read-site https://instalacao-teste.example.net
    docker compose -f compose.yaml -f compose.dev.yaml exec db \
      psql -U vitrine -d vitrine -c "select slug, status, city_code, price_cents from offers"
    ```

    Rode de novo sem mudar nada no site: o resumo diz "sem mudança". Tire uma oferta da divulgação na instalação e leia outra vez: ela vira marcador (`status = removed`, sem payload).
11. Leitura periódica (#5): o `worker` lê o site logo depois da conexão e depois a cada `FEED_READ_INTERVAL` (padrão `4h`). Para ver sem esperar, ponha `FEED_READ_INTERVAL=1m` no `.env` e reinicie o `worker`, ou use "Ler agora" no painel. Mude uma oferta na instalação: ela muda na leitura seguinte, sem comando. O detalhe do site no painel mostra o histórico das leituras, com as páginas e as ofertas vistas, gravadas, retiradas e recusadas, e `make logs` mostra `feed gravado` ou `leitura do feed sem sucesso`. Com a instalação fora do ar, as ofertas ficam e a próxima leitura vem com espera crescente (1, 2, 4... minutos, até 1 hora).
12. Desligue a conexão no painel da instalação: na leitura seguinte, o feed responde `401`, a vitrine encerra a conexão, retira as ofertas e a instalação mostra "Encerrado".
13. Recuse ou encerre (de preferência numa segunda conexão): a vitrine retira as ofertas do site (viram marcadores), revoga a chave na instalação, a página do site diz "A chave foi revogada" e a instalação mostra "Encerrado" (ou "Recusado") na verificação seguinte. Com a instalação fora do ar, a página avisa que a revogação ficou pendente, e o `worker` tenta de novo.

Ao terminar, tire `DEV_PUBLIC_URL` do `.env` e feche o túnel.

### Sites conectados antes do feed v2

A vitrine lê só o feed v2 ([ADR-009](adr/adr-009-leitura-pelo-feed-v2.md)), e o endereço do feed gravado **só muda na reconexão**. Um site de teste conectado antes disso continua com o endereço do v1: a leitura falha com `HTTP 404` (instalação já atualizada) ou "versão do feed não suportada" (instalação antiga), sem retirar ofertas, e o detalhe do site no painel diz o que fazer.

1. Atualize a instalação para a Imobiliária Aberta v0.10.0 ou superior.
2. Conecte o site de novo em `/conectar`, com o mesmo endereço, e autorize na instalação.
3. A reconexão grava o endereço novo, troca a chave, mantém as ofertas e o estado aprovado e agenda a leitura para agora.

Um `.env` criado antes disso pode ter `FEED_READ_INTERVAL=30m`: o valor ainda vale, mas o padrão passou a ser `4h`, e acima de `6h` a aplicação não inicia.

## Armadilhas conhecidas

- **`POSTGRES_PASSWORD` obrigatória.** O Compose recusa subir sem ela. O `make` cria o `.env` com um valor fictício; em produção, troque por uma senha forte.
- **Senha trocada depois do primeiro `make up`.** O PostgreSQL só lê `POSTGRES_PASSWORD` ao criar o volume. Para trocar a senha local, rode `make clean` e suba de novo.
- **`PUBLIC_URL` com `http://`.** A aplicação só aceita `http://` para `localhost`, `127.0.0.1` e domínios `.test`. O `compose.dev.yaml` já usa `http://localhost:3000` (ou `DEV_PUBLIC_URL`, se definida).
- **Chave mestra.** `web`, `worker` e `migrate` não iniciam sem `FEED_KEYS` e `FEED_KEY_ACTIVE`. O `make` gera a chave ao criar o `.env`. Num `.env` criado antes da #33, gere uma com `docker compose -f compose.yaml -f compose.dev.yaml run --rm --no-deps web node dist/cli.js generate-key` e ponha `FEED_KEYS=k1:…` e `FEED_KEY_ACTIVE=k1` no `.env`. Trocar a chave torna ilegíveis as chaves do feed já gravadas: os sites precisam conectar de novo.
- **Pasta `theme/`.** O `web` monta `./theme` em `/theme`, somente leitura. O `make up` cria a pasta vazia, que fica fora do Git; sem `theme/theme.json`, vale só o tema embutido. Para testar um tema, copie o [exemplo](exemplos/tema/theme.json) para `theme/` (veja [como criar um tema](tema.md)).
- **`node_modules` do host.** O contêiner `tools` grava `node_modules/` e `dist/` na pasta do projeto com o seu usuário. Se você alternar entre o Node.js do host e o contêiner, rode `make install` de novo.
- **Prettier ou outro formatador.** O projeto usa só o Biome, e só para TypeScript e JSON. Markdown e YAML não são reformatados.
