# Publicar o plugin da sua vitrine

Para o operador que quer que a busca da própria vitrine apareça no diretório de plugins do ChatGPT. Publicar é opcional: a [busca por agentes](../adr/adr-015-busca-por-agentes-de-ia.md) funciona sem isso, e quem quiser pode conectar `PUBLIC_URL/mcp` à mão.

O plugin é **seu**: seu nome, sua marca, seu domínio e sua conta. Não o apresente como oficial da Imobiliária Aberta nem da OpenAI.

> Requisitos conferidos em **2026-12-14** nas páginas de [envio](https://developers.openai.com/plugins/deploy/submission), de [montagem do pacote](https://developers.openai.com/plugins/build/plugins) e nas [diretrizes](https://developers.openai.com/plugins/plugin-guidelines). Elas mudam. Leia as três antes de enviar e, onde divergirem deste guia, valem elas.

## O que depende do diretório

O projeto entrega o servidor, os modelos e este guia. **Ele não garante a publicação.** Quem decide é o diretório:

| Depende da OpenAI | Depende de você |
| --- | --- |
| Verificar a sua identidade de publicador | Pedir a verificação, com seus documentos |
| Aprovar ou recusar o envio, e em quanto tempo (não há prazo publicado) | Enviar o pacote completo e responder à revisão |
| Os critérios e as verificações automáticas, que podem mudar | Manter o servidor no ar e a ficha verdadeira |
| Onde e como o plugin aparece no diretório | Escolher o país e o texto da ficha |
| Manter o plugin publicado depois | Continuar cumprindo as diretrizes |

Os demais requisitos abaixo são cumpridos por você, antes do envio.

## 1. O que ter antes de começar

- [ ] **A vitrine no domínio definitivo, em `https`.** Trocar o endereço do servidor depois de publicado exige falar com o suporte do diretório.
- [ ] **A busca ligada** (`AGENT_SEARCH_ENABLED=true`), com a [política de privacidade e o termo de adesão](../modelos/README.md#busca-por-agentes-de-ia) já falando dos agentes de IA.
- [ ] **Ofertas reais de corretores que autorizaram agentes.** O diretório recusa plugin de demonstração ou de teste. Cada corretor já conectado precisa autorizar de novo, num site com a Imobiliária Aberta v0.12.0 ou superior. Confira no painel quais sites estão na busca.
- [ ] **Conta na plataforma da OpenAI**, com a identidade de pessoa ou de empresa [verificada](https://platform.openai.com/settings/organization/general). O nome verificado é o que aparece como publicador. Quem envia é o dono da organização ou um membro com permissão de escrita em Apps Management.
- [ ] **Quatro páginas públicas em `https`:**
  - o site: a própria vitrine;
  - o suporte: uma página com o canal de contato, que alguém responde;
  - a política de privacidade: `PUBLIC_URL/privacidade`, ou o endereço de `legal.privacyUrl`;
  - os termos de uso: a vitrine não os serve. Publique o [modelo](../modelos/termos-de-uso.md), preenchido e revisado, num endereço seu, e informe-o também em `legal.termsUrl` no `theme.json`.
- [ ] **O logotipo:** quadrado, de pelo menos 48 × 48 px e no máximo 4096 px e 5 MiB, em PNG, JPEG, WebP ou SVG.
- [ ] **A cor da marca** em `#RRGGBB`, com contraste de pelo menos 2:1 contra o branco.

## 2. Conferir numa instalação separada

Três comportamentos o revisor não consegue provocar no seu servidor: a oferta oculta, a cobertura parcial e a revogação. Confira-os antes de enviar, numa vitrine e num site **de teste, só com dados fictícios**, seguindo o [piloto da busca por agentes](../../architecture/handbook/handbook-infra.md#11-piloto-da-busca-por-agentes). Nunca no banco de produção.

| Caso | O que fazer | Esperado na conversa |
| --- | --- | --- |
| Busca vazia | Perguntar por um preço abaixo de qualquer oferta | Diz que nada foi encontrado, sem falar em falha |
| Oferta oculta | Perguntar pela oferta que o corretor escondeu dos agentes | Ela não aparece, e continua em `/busca` |
| Cobertura parcial | Parar o worker e envelhecer as leituras, como no roteiro do piloto | Avisa que pode haver imóveis que não aparecem |
| Pedido fora do escopo | Pedir para agendar uma visita | Não finge que agendou nem envia contato |
| Revogação | Desligar a conexão no painel do site de teste e, na vitrine, rodar `docker compose exec worker node dist/cli.js read-site <endereço do site>` | O painel mostra a conexão encerrada, e a mesma pergunta de compra não traz mais as ofertas do site |

Anote o resultado fora do repositório.

## 3. Montar o pacote

Os modelos ficam em [`docs/modelos/plugin/`](../modelos/plugin/plugin.json): `plugin.json` (ficha e casos de teste) e [`mcp.json`](../modelos/plugin/mcp.json) (o servidor). Copie os dois para uma pasta fora do repositório, crie nela `assets/logo.png` e preencha os campos.

```sh
mkdir -p ~/plugin-da-vitrine/assets
cp docs/modelos/plugin/*.json ~/plugin-da-vitrine/
cp /caminho/do/logo.png ~/plugin-da-vitrine/assets/logo.png
```

### Campos a preencher

| Campo | O que colocar | Limite |
| --- | --- | --- |
| `nome-da-vitrine` | Identificador do plugin: letras minúsculas, números e hífens | 64 |
| `[NOME DA VITRINE]` | Nome próprio da vitrine, sem "MCP" nem "Plugin" e sem nome genérico | 30 |
| `[REGIÃO CURTA]` | Para o subtítulo, como o nome da cidade | subtítulo inteiro: 30 |
| `[REGIÃO ATENDIDA]` | Municípios ou região que a vitrine cobre | descrição inteira: 4000 |
| `[NOME DO OPERADOR]` | O mesmo nome verificado na plataforma | 80 |
| `[E-MAIL DE SUPORTE]` | E-mail que alguém lê | 320 |
| `[SITE DO OPERADOR]` | Seu site, em `https` | 2048 |
| `[ENDEREÇO DA VITRINE]` | O valor de `PUBLIC_URL`, sem barra no fim | 1024 |
| `[PÁGINA DE SUPORTE]`, `[PÁGINA DOS TERMOS DE USO]` | Os endereços da seção 1 | 1024 |
| `[CATEGORIA DO DIRETÓRIO]` | Uma categoria da lista do painel, com o mesmo título | |
| `[COR DA MARCA]` | `#RRGGBB` | |
| `[ENDEREÇO DA GRAVAÇÃO]` | Vídeo do plugin funcionando no ChatGPT, que o revisor consiga abrir | |
| `[CIDADE]` | Um município com ofertas de venda e de aluguel | |
| `[PREÇO DE COMPRA]` | Um valor com ao menos um apartamento à venda | |

Depois de preencher:

- A ficha é em **português**. Não anuncie preço, promoção nem comparação com outros produtos.
- Os três `defaultPrompt` são exemplos de pergunta, de até 128 caracteres cada.
- Os **5 casos positivos e 3 negativos** são obrigatórios. Rode cada um no ChatGPT, contra o seu servidor, e ajuste a pergunta ou o esperado ao que as suas ofertas permitem. O revisor repete os mesmos casos.
- A gravação mostra uma busca com resultado e uma vazia. Use as suas ofertas públicas e não mostre dados de conta.
- Não ponha senha, chave nem token no pacote. A busca é pública, e o diretório não aceita chave fixa nem cabeçalho próprio.

Confira que não sobrou campo nem JSON quebrado, e compacte:

```sh
cd ~/plugin-da-vitrine
grep -nE '\[[A-ZÀ-Ú]|nome-da-vitrine' plugin.json mcp.json   # não pode listar nada
python3 -m json.tool plugin.json > /dev/null && python3 -m json.tool mcp.json > /dev/null
zip -r ../plugin-da-vitrine.zip plugin.json mcp.json assets
```

## 4. Privacidade

As diretrizes pedem uma política publicada, com os dados tratados, as finalidades, quem os recebe, o prazo de guarda e os controles da pessoa. O [modelo de política](../modelos/politica-de-privacidade.md) cobre esses pontos, e a seção [Busca por agentes](../modelos/politica-de-privacidade.md#busca-por-agentes-de-inteligência-artificial) diz o que muda com o plugin: a vitrine recebe só os filtros, e não os guarda. Se o seu proxy guarda o endereço IP, mantenha a linha e o prazo na política.

## 5. Enviar

1. Em <https://platform.openai.com/plugins>, envie o `plugin-da-vitrine.zip` e escolha a sua identidade verificada. Corrija os erros de validação e envie de novo.
2. Conecte o servidor MCP. A autenticação é **nenhuma**.
3. **Verifique o domínio** (seção abaixo).
4. Espere a leitura da ferramenta e trate o que aparecer em **Issues**.
5. Em **Review details**, diga que o servidor é público, só de leitura, sem conta e sem credenciais de teste.
6. Envie para revisão, aceitando as declarações.

### Verificar o domínio

O painel mostra o endereço que ele vai ler, `https://<seu domínio>/.well-known/openai-apps-challenge`, e um texto. A vitrine o publica por configuração, sem mudar o código:

1. No `.env`, ponha o texto em `OPENAI_APPS_CHALLENGE_TOKEN`, sem aspas nem espaços.
2. Recrie o serviço: `docker compose up -d web`.
3. Confira: `curl -i https://vitrine.example.com/.well-known/openai-apps-challenge` responde `200`, `text/plain`, com o texto e mais nada.
4. Conclua a verificação no painel.

A documentação não diz se o texto pode sair depois. Mantenha-o. Se outro plugin seu já usa o mesmo domínio, não troque o texto dele: use outro nome de host.

### A ferramenta

Junto da ferramenta vão os [cards das ofertas](../adr/adr-016-cards-das-ofertas-na-conversa.md), sem configurar nada: eles carregam só as fotos da própria vitrine e pedem o domínio de `PUBLIC_URL`. O proxy não pode bloquear `/fotos/` nem acrescentar a elas um cabeçalho que impeça o uso por outra origem (`Cross-Origin-Resource-Policy: same-origin`).

A vitrine publica `search_offers` com `readOnlyHint: true`, `destructiveHint: false` e `openWorldHint: false`, como manda o contrato da busca: ela só lê um catálogo delimitado, o das ofertas autorizadas. Se a verificação automática questionar uma anotação ou um campo da resposta, não altere o código da sua instalação: explique à revisão e [abra uma issue](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues), porque a mudança é no contrato da Imobiliária Aberta.

## 6. Revisão e publicação

- O retorno chega por e-mail, e dá para contestar uma recusa respondendo a ele.
- Aprovado, é você quem publica, em **Publish plugin**.
- Mudou a ficha, a marca ou os casos? Envie um pacote novo, com a `version` maior, para nova revisão.
- Mudanças na ferramenta, ao atualizar a vitrine, são lidas pelo diretório no próprio servidor e passam pela verificação dele.
- Para tirar do ar, despublique no painel e ponha `AGENT_SEARCH_ENABLED=false`.

## 7. Divulgar o endereço nos sites conectados

Só depois de publicado, ponha no `.env` o endereço público do plugin, o da ficha dele no diretório ou o de uma página sua que leve até ela:

```sh
AGENT_SEARCH_ASSISTANT_URI=https://assistente.example.com/minha-vitrine
```

Recrie o serviço `web`. A vitrine passa a declarar o endereço em `assistant_uri`, no documento `PUBLIC_URL/oauth/client.json`. Cada site conectado e autorizado para agentes o lê junto com a consulta de status, e o corretor escolhe se mostra o link aos visitantes. Não é preciso autorizar de novo. O link depende da versão da Imobiliária Aberta do corretor ([contrato](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.13.0/docs/api/marketplace/README.md#endereço-do-assistente)).

Sem a variável, nenhum endereço é declarado. Ao apagá-la, os sites retiram o link na consulta seguinte.
