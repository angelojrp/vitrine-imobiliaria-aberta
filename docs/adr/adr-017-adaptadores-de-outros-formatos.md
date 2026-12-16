# ADR-017 — Adaptadores de outros formatos

- **Status:** Aceito
- **Data:** 2026-12-16
- **Deciders:** angelojrp (dono do produto), na direção: outros formatos entram só por adaptadores fora do processo, que servem só o feed v2, sem plugins nem add-ons na vitrine (épico [#39](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/39)). As respostas às questões que o épico deixou abertas (cadastro, autorização, rede, agentes de IA, duplicidade e campos) e o lugar do adaptador de referência foram propostos pelo agente e ficam para confirmação na revisão do PR
- **Escopo:** transversal
- **Relacionado:** [ADR-001](adr-001-hospedagem-e-stack.md) (item 6), [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) (itens 3 e 6), [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md), [ADR-006](adr-006-contrato-do-tema.md), [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) (itens 2, 4, 5, 6 e 8), [ADR-009](adr-009-leitura-pelo-feed-v2.md), [ADR-011](adr-011-copia-local-das-fotos.md) (item 4), [ADR-015](adr-015-busca-por-agentes-de-ia.md) (item 4), [OpenAPI do feed v2](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.12.0/docs/api/marketplace-feed-v2.openapi.json) e [especificação do VRSync](https://developers.grupozap.com/feeds/vrsync/)

---

## Contexto

A vitrine só lê sites que falam o protocolo de marketplace v1 e o feed v2 da Imobiliária Aberta. Muitos corretores usam outro sistema, que exporta outro formato, como o VRSync. Cada formato escrito dentro da vitrine seria mais um leitor para manter, e um plugin de terceiros no processo teria acesso ao banco, à chave mestra e às sessões do painel.

A direção já estava decidida: o formato é convertido por um **adaptador**, um serviço separado que serve o feed v2. Faltava resolver o que o protocolo de marketplace resolvia sozinho:

- **Quem autoriza.** No OAuth, o dono do site consente na própria instalação. Num adaptador, ninguém consente em lugar nenhum.
- **Onde ele está.** O adaptador costuma ficar ao lado da vitrine, por `http` e num endereço privado, exatamente o que o cliente seguro recusa.
- **Quem é o corretor.** O mesmo corretor pode aparecer pelo próprio site e por um adaptador.

---

## Decisão

Um adaptador é uma **conexão como as outras**, com outra forma de nascer. Depois do cadastro, a leitura, a moderação, a cópia das fotos, a visibilidade e a retirada usam o mesmo código.

### 1. A conexão

- `site_connections` ganha `kind`: `oauth`, o padrão, ou `adapter`.
- **Uma conexão é de um corretor só**, identificada pela origem do site dele, como no [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md), item 4. Um adaptador que atende vários corretores tem um endereço de feed para cada um.
- O cadastro é feito no painel, com o site do corretor, o endereço do feed e a chave. A chave fica cifrada como as demais e nunca volta à tela.
- Não há `connection_token`, endpoint de status, aviso de mudança nem revogação: as colunas deles ficam nulas. Recusar ou encerrar apaga a chave na mesma transação, e desligar o adaptador é tarefa do operador.
- A permissão é nova, **`sites:adapters`**, só do admin. Aprovar, suspender e encerrar continuam com as permissões de hoje. O estado inicial segue `CONNECTION_APPROVAL`, para o operador conferir a conversão antes de publicar.

### 2. O que o adaptador serve

- **Só a leitura completa paginada** do feed v2: `GET` no endereço cadastrado, com `limit`, `cursor` e `Authorization: Bearer`. A vitrine não faz busca por ids num adaptador, porque ela só existe para atender o aviso de mudança.
- As mudanças aparecem na passada seguinte, a cada `FEED_READ_INTERVAL` (4 horas), ou no "Ler agora".
- Valem as respostas do [ADR-009](adr-009-leitura-pelo-feed-v2.md). A mais importante é o `401`, que **encerra** a conexão e retira as ofertas: o adaptador só o usa para a chave errada. Se a origem dos dados cair, ele responde `503`, que mantém as ofertas.

### 3. Rede

- As origens dos adaptadores ficam em **`ADAPTER_ORIGINS`**, uma variável de ambiente. Vazia, o padrão, nada pode ser cadastrado nem lido.
- Um **segundo cliente HTTP** só fala com as origens da lista e, nelas, aceita `http` e endereço privado. Continuam valendo o prazo, o limite de tamanho e a recusa de redirecionamento. O cliente dos sites não ganha nenhuma exceção.
- A origem é conferida no cadastro e de novo em cada pedido. Tirá-la da lista para a leitura, sem retirar ofertas, com o motivo no painel.
- **Fotos:** num adaptador, os endereços das fotos também podem estar na origem dele, e só na dele. Elas são copiadas e servidas pela vitrine ([ADR-011](adr-011-copia-local-das-fotos.md)), então o endereço interno nunca chega ao visitante.
- **A `url` da oferta não muda de regra:** `https`, no domínio do site do corretor.

### 4. Autorização do corretor e LGPD

- Quem cadastra **declara** que o corretor autorizou a publicação e aceitou a versão em vigor do termo de adesão, e descreve como (até 500 caracteres). Sem termo em vigor, não há cadastro.
- A declaração fica na conexão, e a auditoria registra a conta, a data e a versão do termo. O texto da descrição não vai para a auditoria.
- Alterar o adaptador, ou reabrir uma conexão encerrada, pede a declaração de novo.
- O operador já é o controlador dos dados. Sem o consentimento na instalação, é ele quem **guarda a prova** da autorização e quem atende o corretor que quiser sair. O guia diz isso, e o termo precisa trazer o canal para esse pedido.

### 5. Agentes de IA

As ofertas de um adaptador **nunca vão a agentes de IA**, mesmo que o feed traga `shareWithAgents`. O [ADR-015](adr-015-busca-por-agentes-de-ia.md) condiciona isso à autorização dada pelo próprio corretor no site dele. A regra fica em `agentOfferCondition`.

### 6. Duplicidade

- Uma conexão por origem já impede os dois caminhos ao mesmo tempo. Cadastrar um adaptador para um site que já tem conexão é recusado. O endereço com e sem `www.` conta como o mesmo site.
- **O OAuth prevalece.** Se o corretor conecta o próprio site, a conexão do adaptador passa a ser `oauth`, na mesma linha e com o mesmo estado, e a auditoria registra a troca. A primeira passada traz as ofertas do site e retira as do adaptador.

### 7. Campos obrigatórios

Os do feed v2, sem regra própria. O contato mínimo da página da oferta é o link do anúncio no site do corretor, que o contrato já exige. O WhatsApp continua opcional.

### 8. Adaptador de referência

- Fica em [`adapters/vrsync/`](../../adapters/vrsync/README.md), como pacote separado, com dependências próprias e sem importar nada de `src/`. A imagem da vitrine não o contém.
- Um contêiner atende um corretor. Quem opera o constrói pelo Compose a partir do repositório; o projeto testa e constrói a imagem no CI, mas não a publica.
- O VRSync só traz a foto original, e a vitrine só copia versões reduzidas. Por isso ele baixa, reduz e serve as fotos.
- Os endereços das fotos vêm do arquivo de terceiros: o adaptador recusa os privados, e também um redirecionamento do arquivo para outra origem que seja privada, para não virar uma porta para a rede interna.

---

## Alternativas consideradas

### A — Plugins ou add-ons dentro do processo — *rejeitada porque* dariam a código de terceiros acesso ao banco, à chave mestra e às sessões, e obrigariam a congelar uma API interna. O contrato estável já existe: o feed v2.

### B — O adaptador implementar o protocolo de marketplace v1, com OAuth — *rejeitada porque* o consentimento seria do próprio operador, numa tela que ele mesmo escreveu. Daria trabalho sem provar nada.

### C — Liberar a rede interna por um campo no painel — *rejeitada porque* quem tomasse uma conta de admin poderia apontar a vitrine para qualquer serviço da rede. A lista no ambiente exige acesso ao servidor.

### D — Usar `FEED_ALLOW_PRIVATE` — *rejeitada porque* libera a rede para todos os sites e só vale com `PUBLIC_URL` local ([ADR-010](adr-010-sites-locais-por-http.md)).

### E — Exigir a busca por ids e o aviso de mudança — *rejeitada por ora porque* dobra o que um adaptador precisa implementar para ganhar horas num arquivo que o sistema de origem costuma gerar uma ou poucas vezes ao dia.

### F — Um adaptador para vários corretores numa conexão só — *rejeitada porque* o feed tem um anunciante por resposta, e a moderação, o termo e a retirada são por corretor.

### G — Manter as duas conexões do mesmo corretor e esconder as ofertas repetidas — *rejeitada porque* os ids são diferentes, e comparar título e preço erra nos dois sentidos.

### H — Adaptador de referência em outro repositório — *rejeitada por ora porque* aqui os testes conferem o feed dele contra a validação da própria vitrine a cada mudança.

---

## Consequências

### Positivas

- Um corretor com outro sistema entra sem que a vitrine ganhe outro leitor.
- O adaptador pode ser escrito em qualquer linguagem e serve a qualquer leitor do feed v2.
- A exceção de rede é pequena, desligada por padrão e não alcança os sites conectados por OAuth.
- Nenhuma dependência nova na vitrine.

### Negativas / trade-offs

- A autorização do corretor vira palavra do operador. A vitrine registra, mas não prova.
- O corretor não vê o status da conexão e não a desliga sozinho: depende do operador.
- Incluir um adaptador exige mudar o `.env` e reiniciar.
- Corretores que dividem o mesmo domínio, como páginas dentro de um sistema comum, não cabem em conexões separadas.
- As mudanças demoram até uma passada completa, mais o intervalo do arquivo de origem.
- A imagem anterior da vitrine não lê um adaptador já cadastrado: numa volta de versão, as ofertas dele param de ser atualizadas.

---

## Substitui e ajusta

| ADR | O que muda |
| --- | --- |
| [ADR-001](adr-001-hospedagem-e-stack.md), item 6 | Um segundo cliente, só para as origens de `ADAPTER_ORIGINS`, aceita `http` e endereço privado |
| [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md), itens 3 e 6 | Permissão `sites:adapters`, só do admin, e as ações `site.adapter_added` e `site.adapter_updated` |
| [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md), itens 2, 5 e 6 | O operador cadastra e guarda a chave **dos próprios adaptadores**. Os sites continuam conectados só pelo corretor |
| [ADR-011](adr-011-copia-local-das-fotos.md), item 4 | As fotos de um adaptador podem vir da origem dele |
| [ADR-015](adr-015-busca-por-agentes-de-ia.md), item 4 | Só conexões `oauth` entram na busca por agentes |

---

## Plano de execução

Tudo no épico [#39](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/39): este ADR, o tipo `adapter` no painel e na leitura, o [guia para escrever um adaptador](../adaptadores.md), o [guia de operação](../operacao/adaptadores.md) e o adaptador do VRSync.

---

## Riscos

- **Operador que publica sem autorização.** A declaração e a auditoria deixam rastro, mas não impedem. O modelo do termo e o guia tratam do comprovante.
- **Adaptador comprometido.** Ele só entrega ofertas no domínio de um corretor e não tem acesso ao banco nem à chave mestra. O texto dele passa pela mesma validação e pelo mesmo escape dos sites.
- **Mudança no VRSync.** O formato é de terceiros e não avisa mudanças. O adaptador registra no log os anúncios que não entende, por motivo.
- **Arquivo vazio ou cortado na origem.** O adaptador de referência mantém o catálogo anterior por até 48 horas. Um adaptador de terceiros que sirva uma lista vazia retira as ofertas: o guia avisa.
