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

## Armadilhas conhecidas

- **`POSTGRES_PASSWORD` obrigatória.** O Compose recusa subir sem ela. O `make` cria o `.env` com um valor fictício; em produção, troque por uma senha forte.
- **Senha trocada depois do primeiro `make up`.** O PostgreSQL só lê `POSTGRES_PASSWORD` ao criar o volume. Para trocar a senha local, rode `make clean` e suba de novo.
- **`PUBLIC_URL` com `http://`.** A aplicação só aceita `http://` para `localhost`, `127.0.0.1` e domínios `.test`. O `compose.dev.yaml` já usa `http://localhost:3000`.
- **Pasta `theme/`.** O `web` monta `./theme` em `/theme`, somente leitura. O `make up` cria a pasta vazia, que fica fora do Git; sem `theme/theme.json`, vale só o tema embutido. Para testar um tema, copie o [exemplo](exemplos/tema/theme.json) para `theme/` (veja [como criar um tema](tema.md)).
- **`node_modules` do host.** O contêiner `tools` grava `node_modules/` e `dist/` na pasta do projeto com o seu usuário. Se você alternar entre o Node.js do host e o contêiner, rode `make install` de novo.
- **Prettier ou outro formatador.** O projeto usa só o Biome, e só para TypeScript e JSON. Markdown e YAML não são reformatados.

## Exemplo de feed v1

O [exemplo de resposta do feed v1](exemplos/feed-v1.json) representa um `200 OK` de `GET /api/marketplace/v1/offers`. As três ofertas, os contatos e as URLs são fictícios; os telefones têm DDD inválido de propósito e os endereços em `example.com` não precisam funcionar. Use o arquivo como amostra local, sem consultar um site real. O [OpenAPI do produtor](https://github.com/angelojrp/imobiliaria-aberta/blob/develop/docs/api/marketplace-feed-v1.openapi.json) é a referência do contrato.

Na resposta, `version` é a versão do feed, `generatedAt` é o instante de geração e `installationVersion` é a versão instalada do site (aqui, desconhecida). `advertiser` reúne o nome público (`name`), o site (`url`), o registro (`creci`) e os contatos (`whatsapp` e `email`). `offers` é a lista completa de ofertas divulgadas pelo site.

| Campo da oferta | Significado |
| --- | --- |
| `id`, `propertyId`, `url` | Identificam a oferta, o imóvel e a página do anúncio. No exemplo, a venda e o aluguel do apartamento têm IDs diferentes e o mesmo `propertyId`. |
| `purpose`, `priceCents`, `currency` | Finalidade (`sale` ou `rent`), preço em centavos (mensal no aluguel) e moeda, sempre `BRL`. |
| `condoFeeCents`, `iptu` | Condomínio mensal em centavos e IPTU com valor em centavos (`amountCents`) e período (`period`: `month` ou `year`); `null` quando não informado. |
| `conditions` | Condições marcadas para a finalidade. A ausência de uma condição não significa que ela foi negada. |
| `property` | Tipo, título e descrição (`type`, `title`, `description`); quartos, banheiros e vagas (`bedrooms`, `bathrooms`, `parkingSpaces`); áreas construída e do terreno em m² (`builtArea`, `landArea`). |
| `location` | Precisão autorizada (`precision`), código IBGE (`cityCode`), município e UF (`city`, `state`). Bairro, referência e coordenadas (`neighborhood`, `reference`, `latitude`, `longitude`) ficam `null` quando não divulgados. |
| `photos` | Galeria em ordem, com endereço público (`url`), posição (`position`, começando em 1) e dimensões em pixels (`width`, `height`). |
| `attributes` | Campos extras públicos: rótulo (`label`), valor (`value`) e unidade (`unit`), quando houver. |
| `responsible` | Corretor responsável visível no site: nome (`name`), CRECI (`creci`) e WhatsApp (`whatsapp`); `null` quando não divulgado. |
| `publishedAt`, `availabilityCheckedAt`, `updatedAt` | Última publicação, última confirmação de disponibilidade (ou `null`) e última atualização da oferta. |
