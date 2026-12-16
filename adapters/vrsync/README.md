# Adaptador do VRSync

Lê o XML do [VRSync](https://developers.grupozap.com/feeds/vrsync/) de **um** corretor e serve as ofertas no feed v2, para a Vitrine Imobiliária Aberta. É o adaptador de referência do [ADR-017](../../docs/adr/adr-017-adaptadores-de-outros-formatos.md).

Para instalar, siga o [guia de operação](../../docs/operacao/adaptadores.md). Para escrever outro, o [guia do adaptador](../../docs/adaptadores.md).

## Configuração

| Variável | Para quê |
| --- | --- |
| `VRSYNC_URL` | Obrigatória. Endereço do XML, `http` ou `https` |
| `SITE_URL` | Obrigatória. Site do corretor, só a origem, em `https`. A mesma do cadastro no painel |
| `ADAPTER_URL` | Obrigatória. Origem deste serviço, como a vitrine o alcança (ex.: `http://adaptador-vrsync:8080`) |
| `FEED_KEY` ou `FEED_KEY_FILE` | Obrigatória. Chave do feed, de 16 a 255 caracteres |
| `ADVERTISER_NAME` | Obrigatória. Nome do anunciante |
| `ADVERTISER_WHATSAPP` | WhatsApp do anunciante: só dígitos, com 55 e DDD |
| `ADVERTISER_CRECI`, `ADVERTISER_EMAIL` | Opcionais |
| `LISTING_URL_TEMPLATE` | Endereço do anúncio, com `{id}` no lugar do `ListingID`. Usado quando o XML não traz `DetailViewUrl` |
| `REFRESH_MINUTES` | Intervalo entre as cargas do XML. Padrão 60, de 5 a 1440 |
| `MAX_AGE_HOURS` | Por quanto tempo servir a última carga boa. Padrão 48, de 1 a 720, e pelo menos o dobro de `REFRESH_MINUTES` |
| `MAX_PHOTOS` | Fotos por anúncio. Padrão 20, de 0 a 50. Use o mesmo valor de `PHOTOS_MAX_PER_OFFER` |
| `DATA_DIR`, `PORT` | Padrões `/data` e `8080` |

## O que é convertido

| VRSync | Feed v2 |
| --- | --- |
| `TransactionType` | `For Sale` é venda, `For Rent` é aluguel e `Sale/Rent` são duas ofertas |
| `ListPrice`, `RentalPrice` | Preço. Só entra o aluguel com `period="Monthly"` ou sem `period` |
| `PropertyType` | `Apartment`, `Penthouse`, `Flat`, `Kitnet`, `Loft` e `Studio` viram apartamento; `Home`, `Condo`, `Village House` e `Sobrado`, casa; `Farm Ranch` e `Agricultural`, rural; `Land Lot`, terreno; o resto de `Commercial`, comercial |
| `displayAddress` | `All` mostra a rua e o ponto no mapa; `Street`, a rua; `Neighborhood` ou nada, só o bairro. `StreetNumber` e `Complement` nunca saem, e o `Address` é cortado no primeiro número que não faça parte do nome da rua |
| `PublishDate` do cabeçalho | Confirmação de disponibilidade, por dia. Sem fuso, vale o horário de Brasília. Sem a data, ou com ela ilegível, vale o dia da carga, com aviso no log |
| `ListDate`, `LastUpdateDate` | Datas do anúncio. Sem elas, valem a primeira vez em que ele foi visto e a última mudança |
| `Media` | Fotos, com a `primary` na frente. Vídeos ficam de fora |
| `Suites`, `YearBuilt` | Campos adicionais |

**Fica de fora**, com o motivo no log: anúncio sem `ListingID`, cidade, preço ou endereço; tipo desconhecido; `ListingID` repetido; endereço em outro domínio.

**Não é convertido:** `Features`, `Warranties`, `PublicationType`, o passeio virtual e `ContactInfo`. O contato é o do anunciante, porque o telefone do anúncio pode não ser WhatsApp.

## Como funciona

1. Ao iniciar e a cada `REFRESH_MINUTES`, baixa o XML (até 200 MB) e converte.
2. Baixa as fotos novas (até 10 MB cada), gera versões de 480, 800 e 1200 pixels, sem metadados, e as guarda em `DATA_DIR`. Uma carga gasta até 15 minutos com fotos; o resto fica para a seguinte, e a foto que falha espera de 30 minutos a um dia. A carga que já tem fotos prontas publica preços e retiradas antes de baixar as novas.
3. Troca o catálogo inteiro de uma vez. Se o XML falhar, vier cortado ou vazio, **mantém o anterior**, registra o motivo e tenta de novo em 5 minutos (em 1, se ainda não tem nenhum).
4. Sem nenhuma carga boa há mais de `MAX_AGE_HOURS`, responde `503`. A vitrine mantém as ofertas pelas regras dela.

`DATA_DIR` guarda também `state.json`, com as datas de cada oferta. Sem ele, ou com ele estragado, as datas recomeçam, e as fotos são baixadas de novo.

| Rota | Resposta |
| --- | --- |
| `GET /feed/v2/offers` | O feed, com a chave em `Authorization: Bearer` |
| `GET /photos/<nome>.jpg` | As versões das fotos, sem chave |
| `GET /healthz` | `200`, com `catalog` dizendo se há uma carga recente |

## Desenvolvimento

O Node.js 24 roda o TypeScript direto, sem build: não use `enum` nem propriedades no construtor, que ele não aceita. Os testes ficam em [`test/adapter-vrsync.test.ts`](../../test/adapter-vrsync.test.ts) e rodam com os da vitrine, por `make test`. `make adapter-image` constrói a imagem.
