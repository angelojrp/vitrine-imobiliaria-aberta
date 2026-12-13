# API de leitura

Para quem opera uma vitrine e quer levar os números por município e a lista de sites conectados para outro sistema próprio: um relatório, um CRM, um site institucional. É só leitura. As decisões estão no [ADR-014](../adr/adr-014-api-de-leitura.md), e o contrato completo, com exemplos, no [OpenAPI](leitura-v1.openapi.json).

## Ligar

A API fica desligada enquanto não houver uma chave.

1. Se o outro sistema vai ler as **conexões**, confira antes se o seu termo de adesão avisa que os dados públicos do anunciante podem ser usados nele. O [modelo](../modelos/termo-de-adesao.md) traz o texto. Quem aceitou uma versão anterior não leu esse aviso: fale com esses corretores.
2. Entre no painel como administrador e abra **Chaves da API**.
3. Dê à chave o nome do sistema que vai usá-la, marque o que ela pode ler e crie.
4. Copie a chave na hora e guarde-a como segredo no outro sistema. Ela não aparece de novo.

Crie uma chave para cada sistema. Para cortar o acesso, revogue-a no painel: ela deixa de valer na requisição seguinte.

## Chamar

A chave vai no cabeçalho `Authorization`, nunca no endereço:

```sh
curl -H "Authorization: Bearer $VITRINE_API_KEY" https://vitrine.example.com/api/v1/municipios
```

| Caminho | Acesso da chave | O que traz |
| --- | --- | --- |
| `/api/v1/municipios` | Municípios (`cities:read`) | Anunciantes e ofertas por município, se ele está liberado, o modo de publicação e o limite de referência |
| `/api/v1/conexoes` | Conexões (`connections:read`) | Sites conectados, estado, datas, dados públicos do anunciante e ofertas por município |

As contagens de um município são as da tela **Municípios** do painel:

| Campo | O que conta |
| --- | --- |
| `stored` | Tudo o que está guardado, de qualquer conexão. `confirmed` são as ofertas com a disponibilidade confirmada no prazo |
| `ready` | O que aparece se o município estiver publicado. É o número a comparar com `threshold` |
| `visible` | O que as páginas mostram agora |
| `hidden` | O que está guardado sem aparecer |

## Ler todas as páginas

Cada resposta traz até 100 itens (`limit` aceita até 200). Se `nextCursor` não for `null`, repita o pedido com `?cursor=<nextCursor>`. O cursor só vale na mesma coleção.

Os dados são os do instante de cada página (`generatedAt`).

## Erros

O corpo é sempre `{"error": "<código>"}`.

| Resposta | Código | O que fazer |
| --- | --- | --- |
| `400` | `invalid_request` | Corrija `limit` ou `cursor` |
| `401` | `invalid_key` | Confira a chave e o cabeçalho; ela pode ter sido revogada |
| `403` | `insufficient_scope` | Crie uma chave com o acesso que falta |
| `404` | `not_found` | Confira o caminho |
| `429` | `too_many_requests` | Espere os segundos de `Retry-After`. O limite é de 60 pedidos por minuto por chave e 120 por IP |

## Cuidados

- **Conexão `rejected` ou `ended`:** a autorização do corretor acabou, e `advertiser` vem `null`. Apague os dados dele que você guardou.
- **Ofertas não saem pela API.** Um sistema que queira as ofertas pede a própria autorização ao corretor pelo protocolo de marketplace.
- **Versão:** campos novos podem aparecer em `/api/v1` a qualquer momento. Ignore o que não conhecer.
- **Backup restaurado:** uma chave revogada depois do backup volta a valer. Confira a lista no painel depois de restaurar.
