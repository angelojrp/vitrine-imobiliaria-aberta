# Esquemas do protocolo de marketplace v1

Cópia dos JSON Schemas (2020-12) da [especificação do protocolo de conexão a marketplaces, versão 1](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.8.0/docs/api/marketplace/README.md), da Imobiliária Aberta **v0.8.0** (licença Apache-2.0). Os testes validam com eles o que a vitrine publica, o que a instalação simulada responde e o feed que a vitrine lê ([ADR-008](../../../docs/adr/adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md)).

| Esquema | Quem publica | Usado em |
| --- | --- | --- |
| `client-metadata-v1.schema.json` | Marketplace (a vitrine) | `/oauth/client.json` |
| `marketplace-discovery-v1.schema.json` | Marketplace (a vitrine) | `/.well-known/imobiliaria-aberta` |
| `connection-status-v1.schema.json` | Marketplace (a vitrine) | `/api/conexoes/status` (#34) |
| `installation-metadata-v1.schema.json` | Instalação | instalação simulada dos testes |
| `token-response-v1.schema.json` | Instalação | instalação simulada dos testes |
| `marketplace-feed-v1.openapi.json` | Instalação | contrato do feed v1 (OpenAPI 3.1, `GET /api/marketplace/v1/offers`): os testes conferem o fixture `../feed-v1/feed.json` e o exemplo do próprio OpenAPI contra o schema da resposta `200` e contra a validação da vitrine (`src/feed/contract.ts`, #44) |

O `marketplace-feed-v1.openapi.json` vem de `docs/api/` da mesma tag ([guia do feed](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.8.0/docs/api/README.md)); o contrato do feed é o mesmo na v0.9.0. O fixture do feed, com dados fictícios, fica em [`../feed-v1/feed.json`](../feed-v1/feed.json).

Não edite os arquivos à mão: ao adotar uma versão nova da especificação, copie os esquemas da tag correspondente e atualize este README. Só a formatação segue o Biome do projeto.
