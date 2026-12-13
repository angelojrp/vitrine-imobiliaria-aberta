# Exemplos

- [`tema/`](tema/theme.json): tema de exemplo, para copiar para `theme/` (veja [como criar um tema](../tema.md)).
- [`feed-v2.json`](feed-v2.json): resposta fictícia da leitura completa do feed v2 (`GET /api/marketplace/v2/offers`), uma página só, com três ofertas. Todos os dados são inventados (domínio `example.com`, nomes e telefones fictícios). O contrato normativo é o [guia do feed v2](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.11.0/docs/api/README.md).
- [`feed-v2-municipio.json`](feed-v2-municipio.json): variação fictícia do feed v2 com uma oferta cuja localização se limita ao município, sem bairro nem coordenadas. Ele é do feed 2.0, sem `variants`: continua sendo lido, e as ofertas aparecem sem foto.

## Campos do `feed-v2.json`

**Envelope.** `version` é a versão do contrato (o MINOR só acrescenta campos opcionais; ignore os que não conhecer). `generatedAt` é o instante da geração da página. `installationVersion` é a versão da Imobiliária Aberta instalada no site. `advertiser` identifica o site do corretor: `name`, `url`, `creci`, `whatsapp` e `email`. `offers` são as ofertas da página, entre as publicadas, disponíveis e marcadas para divulgação. `nextCursor` é o cursor da próxima página, que volta como veio em `?cursor=`, ou `null` na última: só depois dela a ausência de uma oferta quer dizer que ela saiu do feed.

**Oferta.** `id` identifica a oferta e `propertyId` o imóvel (venda e aluguel do mesmo imóvel compartilham o `propertyId`, como nas duas primeiras ofertas). `url` é a página da oferta no site do corretor. `purpose` é a finalidade (`sale` ou `rent`). `priceCents` é o preço em centavos de real, `currency` é sempre `BRL`, `condoFeeCents` é o condomínio em centavos e `iptu` traz `amountCents` e `period` (`null` quando não informado). `conditions` lista as condições marcadas (por exemplo `acceptsFinancing`); lista vazia significa "não informado", nunca uma negativa.

**`property`.** `type` (por exemplo `apartment`, `land`), `title`, `description`, `bedrooms`, `bathrooms`, `parkingSpaces`, `builtArea` e `landArea` (em m², `null` quando não se aplica).

**`location`.** `precision` define o recorte autorizado pelo corretor (`neighborhood`, `point`...). `cityCode` é o código IBGE do município, e `city` e `state` o nome e a UF. `neighborhood`, `reference`, `latitude` e `longitude` vêm `null` quando a precisão não os autoriza.

**Demais campos.** `photos` traz `url` (pública, no site do corretor), `position`, `width` e `height` da original e, desde o feed 2.1, `variants`: as versões reduzidas, cada uma com `url`, `width` e `height`. A vitrine copia só essas versões e ignora a foto que não as traz ([ADR-011](../adr/adr-011-copia-local-das-fotos.md)). `attributes` são os campos adicionais públicos, com `label`, `value` e `unit`. `responsible` é o corretor responsável (`name`, `creci`, `whatsapp`), só quando visível no site, senão `null`. `publishedAt`, `availabilityCheckedAt` e `updatedAt` são datas ISO 8601 em UTC (a confirmação de disponibilidade pode ser `null`).
