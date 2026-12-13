# ADR-014 — API de leitura para os sistemas do operador

- **Status:** Aceito
- **Data:** 2026-12-13
- **Deciders:** angelojrp (dono do produto), em ter a API só de leitura, versionada e desligada sem chave, os dois escopos, a chave mostrada uma vez e guardada só como hash, o limite por chave, o contrato em OpenAPI e a lista do que nunca sai (issue [#128](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/128)). Os caminhos, os números dos limites, a permissão nova, a revogação que apaga a linha e o que a API diz das conexões fechadas foram propostos pelo agente e ficam para confirmação na revisão do PR
- **Escopo:** backend
- **Relacionado:** [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) (permissões e auditoria), [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md), [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md), [ADR-012](adr-012-termo-de-adesao-no-painel.md), [ADR-013](adr-013-publicacao-por-municipio.md), épico [#28](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/28)

---

## Contexto

Quem opera uma vitrine costuma ter outros sistemas: um site institucional, um relatório, um CRM. Para saber quantos anunciantes há numa cidade ou quais sites estão conectados, hoje só olhando o painel ou lendo o banco.

As forças em jogo:

- **Ler o banco prende o outro sistema ao esquema interno**, que muda a cada versão.
- **O corretor autorizou a divulgação nesta vitrine**, e não a entrega das ofertas a qualquer sistema.
- **A API sai do painel**, com uma credencial que fica guardada em outro lugar e pode vazar.
- **Os dados do anunciante são pessoais** quando ele é uma pessoa física.

---

## Decisão

### 1. Duas coleções, só leitura

| Caminho | O que traz | Escopo |
| --- | --- | --- |
| `GET /api/v1/municipios` | Por município: código do IBGE, nome, UF, se está liberado e as contagens da tela do painel. Mais o modo de publicação e o limite de referência | `cities:read` |
| `GET /api/v1/conexoes` | Por site: identificador, endereço, estado, datas, dados públicos do anunciante e quantas ofertas ele tem em cada município | `connections:read` |

- Os caminhos ficam em português, como as outras rotas, e os campos, em inglês.
- As contagens saem da mesma função do painel (`countByCity`). Elas separam o que está guardado do que aparece.

### 2. Chave no cabeçalho

- A chave vai em `Authorization: Bearer <chave>`. Na URL ela não é aceita, porque a URL fica em logs e históricos.
- Ela tem 256 bits aleatórios e o prefixo `vitrine_api_`, que ajuda as ferramentas de varredura a achar um vazamento.
- O banco guarda só o SHA-256. A chave aparece **uma vez**, na tela que a criou.
- A chave é da instalação, e não da pessoa: bloquear a conta que a criou não a revoga.
- **Sem nenhuma chave criada, a API está desligada**: todo pedido recebe `401`.

### 3. Conferência antes dos dados

- Chave ausente, mal formada, desconhecida ou revogada: `401`, sem dizer qual dos casos e antes de consultar os dados.
- Chave sem o escopo da coleção: `403`.
- Cada rota declara o escopo. A que não declarar é negada por padrão.
- A chave é lida do banco a cada pedido, sem cache: a revogada deixa de valer na requisição seguinte.

### 4. Quem cria e revoga

- Permissão nova **`api_keys:manage`**, só do `admin`. Uma chave leva dados para fora da vitrine, o que pesa mais que a moderação do dia a dia.
- Criar e revogar entram na auditoria (`api_key.created` e `api_key.revoked`), com o nome e os escopos, nunca a chave nem o hash.
- **Revogar apaga a linha.** O painel lista só as chaves em vigor, e o histórico é a auditoria.
- O painel mostra o último uso, com precisão de um minuto, para a leitura não gravar a cada pedido.

### 5. Limites

- **60 pedidos por minuto por chave** e **120 por minuto por IP**, este contado antes da chave. Acima, `429` com `Retry-After`.
- Páginas de 100 itens por padrão e 200 no máximo, com cursor opaco.
- Toda resposta leva `Cache-Control: no-store`: nenhum cache compartilhado guarda dados de contato.

### 6. O que sai e o que nunca sai

- A API escolhe os campos **um a um**. Do anunciante saem só nome, endereço do site, CRECI, WhatsApp e e-mail. Um campo desconhecido que o feed traga fica guardado, mas não sai.
- **Nunca saem**, nem em parte: chaves do feed, `connection_token` e qualquer outra credencial; anotações internas, contas do painel e auditoria; dados de visitantes; e o conteúdo das ofertas. A mensagem do operador ao corretor e os erros de leitura também ficam de fora.
- **Conexão recusada ou encerrada** continua na lista, com o estado, mas sem os dados do anunciante. A autorização do corretor acabou, e o outro sistema precisa saber disso para apagar a cópia dele.

### 7. Contrato e compatibilidade

- O contrato é o OpenAPI em [`docs/api/leitura-v1.openapi.json`](../api/leitura-v1.openapi.json). Um teste reprova a resposta que sair dele, inclusive com um campo a mais.
- **Não muda a versão do caminho:** acrescentar campo, parâmetro opcional, coleção ou valor a uma lista. Sobe o MINOR, no campo `version`. Quem consome ignora o que não conhece.
- **Muda para `/api/v2`:** remover ou renomear campo, mudar o tipo ou o significado dele, ou exigir algo novo. A versão anterior continua por pelo menos uma versão menor da vitrine, com aviso nas notas.

### 8. Aviso ao corretor

O modelo de termo de adesão passa a dizer que os dados públicos do anunciante podem ser usados em outros sistemas do operador. Quem aceitou um termo anterior não leu isso. A tela que cria a chave pede ao operador que confira o termo antes de liberar o acesso a conexões.

---

## Alternativas consideradas

### A — Acesso de leitura ao banco — *rejeitada porque* prende o outro sistema ao esquema e expõe chaves cifradas, contas e auditoria.

### B — OAuth 2.0 com `client_credentials` — *rejeitada porque* pede um servidor de tokens e renovação para um caso em que o mesmo operador cuida dos dois lados.

### C — Usar a sessão do painel — *rejeitada porque* um sistema não faz TOTP, e a sessão dá acesso a muito mais que a leitura.

### D — Entregar também as ofertas — *rejeitada porque* o corretor autorizou a divulgação nesta vitrine. Outro sistema pede a própria autorização pelo protocolo de marketplace.

### E — Guardar o final da chave para mostrar no painel — *rejeitada porque* o nome já identifica a chave, e o banco fica só com o hash.

### F — Manter a chave revogada no banco, com a data — *rejeitada porque* repete a auditoria e pede mais um prazo de retenção.

### G — Prazo de validade obrigatório — *rejeitada por ora porque* um relatório pararia sem aviso. O último uso no painel mostra a chave esquecida.

### H — Responder `404` enquanto não há chave — *rejeitada porque* diria a um estranho se a API está em uso, e quem integra não saberia se errou o caminho ou a chave.

---

## Consequências

### Positivas

- O outro sistema depende de um contrato publicado, e não do banco.
- Cada sistema tem a própria chave, e revogar uma não para os outros.
- Os números da API e do painel não divergem, porque vêm da mesma função.

### Negativas / trade-offs

- O esquema do banco muda mais livre, mas a API passa a ser mais um contrato a manter.
- Cada pedido a `municipios` refaz a contagem inteira, mesmo para uma página. O limite por chave segura o custo.
- Os limites ficam na memória de cada processo `web`: com dois processos, o limite efetivo dobra.
- Duas páginas mostram instantes diferentes. `generatedAt` diz o de cada uma.

---

## Substitui e ajusta

| ADR | O que muda |
| --- | --- |
| [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) | Item 3: permissão `api_keys:manage`, só do admin. Item 6: ações `api_key.*` |

---

## Plano de execução

A issue [#128](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/128) entrega tudo: banco, chaves, tela, rotas, contrato e modelos de termo e de política.

Ficam de fora a escrita pela API e os avisos de mudança para outros sistemas.

---

## Riscos

- **Chave vazada** entrega contatos que, em boa parte, já são públicos nas páginas, e também os de sites ainda não aprovados. O escopo separado, o último uso e a revogação imediata reduzem o dano.
- **Backup antigo restaurado** traz de volta uma chave revogada depois dele. O guia da API pede para conferir a lista depois de restaurar.
- **Dados pessoais fora da vitrine:** a retenção do outro sistema é responsabilidade do operador, que é o controlador.
