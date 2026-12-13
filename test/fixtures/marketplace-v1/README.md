# Esquemas do protocolo de marketplace v1

Cópia dos JSON Schemas (2020-12) da [especificação do protocolo de conexão a marketplaces, versão 1](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.12.0/docs/api/marketplace/README.md), da Imobiliária Aberta **v0.12.0** (licença Apache-2.0), e o OpenAPI do feed da mesma versão (feed 2.2, com a marca `shareWithAgents`). A v0.12.0 acrescentou ao documento do cliente a capacidade `agents.search` e o `assistant_uri` ([ADR-012](../../../docs/adr/adr-012-busca-por-agentes-de-ia.md)); os demais esquemas são os da v0.10.0. Os testes validam com eles o que a vitrine publica, o que a instalação simulada responde e o feed que a vitrine lê ([ADR-008](../../../docs/adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)).

| Esquema | Quem publica | Usado em |
| --- | --- | --- |
| `client-metadata-v1.schema.json` | Marketplace (a vitrine) | `/oauth/client.json` |
| `marketplace-discovery-v1.schema.json` | Marketplace (a vitrine) | `/.well-known/imobiliaria-aberta` |
| `connection-status-v1.schema.json` | Marketplace (a vitrine) | `/api/conexoes/status` (#34) |
| `change-notice-v1.schema.json` | Instalação | corpo do `POST /api/conexoes/avisos`: os testes conferem que o schema e a validação da vitrine (`src/connections/change-notice.ts`) concordam (#95) |
| `installation-metadata-v1.schema.json` | Instalação | instalação simulada dos testes |
| `token-response-v1.schema.json` | Instalação | instalação simulada dos testes |
| `marketplace-feed-v2.openapi.json` | Instalação | contrato do feed v2 (OpenAPI 3.1, `GET /api/marketplace/v2/offers`): os testes conferem o fixture `../feed-v2/feed.json` e os exemplos do próprio OpenAPI contra o schema da resposta `200` e contra a validação da vitrine (`src/feed/contract.ts`, #44 e #75) |

A pasta `agent-search/` traz o [contrato da busca para agentes de IA 1.0](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.12.0/docs/api/marketplace/agent-search/README.md), da mesma tag, usado em `test/agent-search.test.ts` (#88):

| Arquivo | O que os testes conferem |
| --- | --- |
| `agent-search/tool-v1.json` | A ferramenta e as instruções que `/mcp` publica são iguais a ele |
| `agent-search/input-v1.schema.json` | Os argumentos das buscas dos testes |
| `agent-search/result-v1.schema.json` | Toda resposta da busca, em todos os estados |
| `agent-search/examples/` | Os exemplos publicados passam nos schemas |

O `marketplace-feed-v2.openapi.json` vem de `docs/api/` da tag `v0.12.0` ([guia do feed](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.12.0/docs/api/README.md)). O fixture do feed, com dados fictícios, fica em [`../feed-v2/feed.json`](../feed-v2/feed.json).

Não edite os arquivos à mão: ao adotar uma versão nova da especificação, copie os esquemas da tag correspondente e atualize este README. Só a formatação segue o Biome do projeto.
