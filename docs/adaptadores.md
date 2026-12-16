# Como escrever um adaptador

Um adaptador é um serviço que lê as ofertas de um corretor em outro formato e as entrega no **feed v2** da Imobiliária Aberta. Ele roda fora da vitrine, em qualquer linguagem. O porquê está no [ADR-017](adr/adr-017-adaptadores-de-outros-formatos.md), e a instalação, no [guia de operação](operacao/adaptadores.md).

Para o VRSync, já existe um pronto: [`adapters/vrsync/`](../adapters/vrsync/README.md). Ele também serve de exemplo.

## O mínimo

| Precisa | Não precisa |
| --- | --- |
| Uma rota `GET` com a leitura completa, paginada | Busca por ids (`/lookup`) |
| Conferir a chave em `Authorization: Bearer` | Aviso de mudança |
| Versões reduzidas das fotos, em JPEG | OAuth, documento do cliente, status |

O contrato é o [OpenAPI do feed v2](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.12.0/docs/api/marketplace-feed-v2.openapi.json). Há um [exemplo de resposta](exemplos/feed-v2.json) neste repositório.

**Um endereço de feed é de um corretor.** Se o seu adaptador atende vários, dê um endereço a cada um: a vitrine identifica a conexão pelo site do corretor.

## O pedido e a página

A vitrine pede `GET <endereço>?limit=200` e depois repete com `&cursor=<nextCursor>`, até ele vir `null`.

- `nextCursor` é obrigatório. Use letras, números, `-` e `_`, até 512 caracteres.
- Entregue as ofertas em ordem de `id` e use o último id como cursor. Assim, uma atualização no meio da leitura não repete nem pula ofertas.
- A vitrine espera 1,2 segundo entre os pedidos e para em 100 páginas ou 10 minutos.

**O que não vem até a última página é retirado da vitrine.** Nunca entregue uma lista incompleta: se a origem falhou, responda `503`.

| Resposta | O que a vitrine faz |
| --- | --- |
| `200` | Grava a página |
| `401` | **Encerra a conexão** e retira todas as ofertas. Só para a chave errada |
| `400` com `{"error": "invalid_cursor"}` | Recomeça a leitura, uma vez |
| `429` ou `503`, com ou sem `Retry-After` | Mantém as ofertas e tenta de novo, em 1 minuto, dobrando até 1 hora |
| Redirecionamento | Trata como falha |

Uma lista vazia com `200` é aceita e tira tudo do ar. Se a origem mandar um arquivo vazio, desconfie dela.

## A oferta

Valores em centavos, datas em UTC e `null` no que você não sabe. Uma oferta fora do contrato é recusada sozinha, e o motivo aparece no detalhe do site, no painel.

| Campo | Cuidado |
| --- | --- |
| `id` e `propertyId` | UUID **estável**: o mesmo anúncio precisa ter o mesmo id em toda leitura. Derive do código dele, por exemplo com um hash. Venda e aluguel do mesmo imóvel são duas ofertas com o mesmo `propertyId` |
| `url` | Página do anúncio, em `https`, no domínio do site do corretor. É o contato mínimo e o endereço que os buscadores vão indexar |
| `priceCents` | No aluguel, o valor **mensal**. Deixe de fora a temporada |
| `location` | Respeite a precisão que o corretor escolheu. Nunca mande número nem complemento. Coordenadas, só com `precision: "point"` |
| `location.cityCode` | Código do IBGE, se tiver. Sem ele, a vitrine procura pelo nome e pela UF |
| `availabilityCheckedAt` | Quando a origem confirmou que o imóvel continua disponível. Sem uma data nos últimos 30 dias aqui ou em `publishedAt`, a oferta **some** |
| `publishedAt`, `updatedAt` | Não use a hora da resposta: a oferta pareceria nova a cada leitura |
| `advertiser.whatsapp` e `responsible` | Só um número que seja mesmo WhatsApp, com o DDI 55. Na dúvida, `null` |
| `shareWithAgents` | Não tem efeito: ofertas de adaptador não vão a agentes de IA |

Não mande dados pessoais que o contrato não pede, como o e-mail do corretor responsável ou o nome do proprietário.

## As fotos

A vitrine não mostra a foto do endereço original. Ela copia as **versões reduzidas** listadas em `photos[].variants`, e uma foto sem elas é ignorada.

- Ofereça 480 e 800 pixels de largura em todas, e 1200 também na principal. Acima de 1600, a versão é ignorada.
- Só JPEG, até 2 MB, com `Content-Type: image/jpeg`.
- `width` e `height` precisam ser os do arquivo (a altura pode diferir em 1 pixel).
- O endereço da versão precisa ser diferente do da foto (`photos[].url`), e mudar quando a imagem mudar.
- As fotos podem estar no próprio adaptador, mesmo por `http` e na rede interna, ou num endereço público em `https`. A vitrine as pede **sem a chave**.
- Mantenha os arquivos por alguns dias depois que a oferta sair: a vitrine pode ainda não ter relido o feed.

## Segurança

- Compare a chave em tempo constante e não a escreva no log.
- Trate o arquivo de origem como conteúdo de terceiros: limite o tamanho, não carregue entidades externas de XML e não siga endereços dele para a rede interna.
- Tire os metadados das fotos, que podem ter a localização da câmera.

## Conferir

1. Valide uma resposta contra o OpenAPI do feed v2.
2. Cadastre o adaptador numa vitrine de testes, com `CONNECTION_APPROVAL=manual`.
3. No detalhe do site, veja o histórico da leitura: ofertas recusadas, com o motivo, e municípios não encontrados.
4. Desligue a origem dos dados e use "Ler agora": a leitura precisa falhar sem retirar ofertas.
5. Aprove a conexão e confira as fotos na mesma tela.
