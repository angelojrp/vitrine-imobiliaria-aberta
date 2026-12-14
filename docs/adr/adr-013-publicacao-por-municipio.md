# ADR-013 — Publicação das ofertas por município

- **Status:** Aceito
- **Data:** 2026-12-13
- **Deciders:** angelojrp (dono do produto), em ter os dois modos, esconder sem retirar, o limite de referência, a permissão nova, a auditoria e o aviso ao corretor (issues [#127](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/127) e [#131](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/131)). O lugar no banco, as respostas das páginas, os papéis, os valores iniciais do limite, a revisão dos caches e a regra da mensagem foram propostos pelo agente e ficam para confirmação na revisão do PR
- **Escopo:** backend
- **Relacionado:** [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) (permissões e auditoria), [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md), [ADR-004](adr-004-urls-canonica-e-indexacao.md) (itens 2 e 4), [ADR-005](adr-005-municipios-pela-tabela-do-ibge.md), [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) (itens 3 e 7), [ADR-011](adr-011-copia-local-das-fotos.md), [ADR-012](adr-012-termo-de-adesao-no-painel.md), épico [#28](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/28)

---

## Contexto

A aprovação é por site: aprovada a conexão, todas as ofertas dele aparecem, em qualquer município. Quem está começando uma vitrine fica com páginas de cidades que têm uma ou duas ofertas.

As forças em jogo:

- **Página quase vazia é ruim** para o visitante e para os buscadores.
- **Aprovar um site e abrir uma cidade são decisões diferentes.** O operador precisa poder aprovar o site agora, para as ofertas já serem lidas, e abrir cada município quando houver o bastante.
- **A configuração não fica no banco** (handbook de backend). Mas uma decisão que muda toda semana, com autor e data, não cabe numa variável de ambiente.
- **As listas ficam 60 segundos em memória** no `web`. O operador que fecha um município espera que ele suma na hora.
- **O corretor não vê o painel.** Se o site dele está aprovado e nada aparece, ele precisa saber por quê.

---

## Decisão

### 1. Dois modos de publicação

- **Todos os municípios** (`all`, o padrão): funciona como antes deste ADR.
- **Só os liberados** (`released`): a oferta aparece quando passa na regra de sempre **e** o município dela está liberado. As demais continuam lidas e guardadas, sem aparecer.
- A **oferta sem município resolvido** ([ADR-005](adr-005-municipios-pela-tabela-do-ibge.md)) não aparece no modo `released`.

### 2. No banco

- `offer_publication` guarda o modo e o limite de referência, numa linha só. A migração cria a linha com o modo `all`.
- `released_cities` guarda os municípios liberados, pelo código do IBGE.
- São **decisões de moderação**, como aprovar um site, e não configuração da instalação. A configuração continua fora do banco.

### 3. A lista e o modo são independentes

- Dá para liberar municípios ainda no modo `all`, e assim preparar a lista antes de mudar.
- Mudar para `released` **não libera nada sozinho**: com a lista vazia, nenhuma oferta aparece. A tela (#132) avisa antes de confirmar.
- Voltar para `all` mantém a lista guardada.

### 4. O que as páginas respondem

| Página | Município não liberado |
| --- | --- |
| `/<uf>/<municipio>` e `/<uf>/<municipio>/<tipo>` | `404`, como um município sem oferta visível (ADR-004, item 2) |
| `/imovel/<slug>` | `404`, como a oferta de um site suspenso |
| `/busca`, início, contadores e filtro de municípios | Sem as ofertas e sem o município |
| `sitemap.xml` | Sem as páginas do município |

- É `404` e **não `410`**: a oferta continua ativa no site do corretor e pode aparecer depois. O `410` continua só para a oferta que saiu do feed, em qualquer modo.
- Nenhuma página diz que existe oferta escondida.

### 5. Fechar um município que estava aberto

- As páginas somem na requisição seguinte e passam a responder `404`. Os buscadores as tiram do índice nas visitas seguintes. A página da oferta já apontava a canônica para o site do corretor, que não muda.
- **Nada é apagado.** As ofertas continuam lidas, com as regras de retenção do [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md), e as fotos continuam copiadas ([ADR-011](adr-011-copia-local-das-fotos.md)). Ao liberar de novo, tudo volta na hora, com os mesmos endereços.

### 6. Região atendida

`MARKETPLACE_REGION_STATES` e `MARKETPLACE_REGION_CITIES` continuam só **declarando** a região no documento do protocolo (ADR-008, item 3). Elas não escondem ofertas nem limitam o que o operador libera. Um município pode estar na região declarada e ainda não estar aberto.

### 7. Quem decide

- A permissão nova **`cities:manage`** cobre liberar, fechar, mudar o modo e mudar o limite. O `admin` e o `operator` a têm: abrir um município é moderação do dia a dia, como aprovar um site, e tudo pode ser desfeito.
- Cada mudança entra na auditoria, na mesma transação: `city.released`, `city.closed`, `publication.mode_changed` e `publication.threshold_changed`. Repetir o que já vale não grava nada.

### 8. Limite de referência

- São dois números: quantos **anunciantes** e quantas **ofertas** o operador quer antes de abrir um município. Começam em 3 e 20, só como ponto de partida.
- O limite **não libera nada sozinho**. Ele serve para a tela destacar os municípios prontos ou quase prontos (#132).

### 9. Vale na requisição seguinte

Liberar, fechar ou mudar o modo sobe um número de **revisão** em `offer_publication`. As três listas em memória (municípios, início e sitemap) conferem a revisão antes de usar o que guardaram. Se ela mudou, refazem a lista.

### 10. Aviso ao corretor

- Com a conexão aprovada e sem mensagem do operador, o status da conexão diz **quantas ofertas** estão em município ainda não aberto e quantas estão sem município reconhecido, com o que fazer em cada caso.
- **A mensagem do operador, quando existe, vale inteira**, sem acréscimo. Quem escreveu respondeu ao corretor com as próprias palavras, e o texto tem limite de 500 caracteres.
- O `updated_at` do status continua sendo a data da última mudança de **estado**.

---

## Alternativas consideradas

### A — Variáveis de ambiente para o modo e a lista — *rejeitada porque* cada município aberto pediria acesso ao servidor e um reinício, sem registro de quem decidiu.

### B — Responder `410` no município fechado — *rejeitada porque* o `410` diz ao buscador que a página saiu de vez. A oferta segue ativa e pode voltar no dia seguinte.

### C — Página "em breve" para o município fechado — *rejeitada porque* cria a página vazia que o modo quer evitar.

### D — Deixar de ler, ou apagar, as ofertas dos municípios fechados — *rejeitada porque* o operador precisa das contagens para decidir, e abrir o município teria de esperar uma leitura e a cópia das fotos.

### E — Liberar sozinho os municípios já visíveis ao mudar para `released` — *rejeitada porque* a mudança de modo passaria a fazer duas coisas, e o operador teria de fechar um por um os que não queria. A lista pode ser preparada antes.

### F — Só o admin muda o modo — *rejeitada porque* o `operator` já pode esconder todas as ofertas suspendendo os sites. Uma segunda permissão não protegeria nada a mais.

### G — Limpar os caches por uma chamada no processo — *rejeitada porque* só alcança o processo que recebeu a chamada, cada função precisaria conhecer os caches, e uma lista montada durante a mudança poderia voltar para a memória depois da limpeza.

### H — Tirar o cache das listas — *rejeitada porque* o início e o sitemap refariam as consultas mais caras a cada visita.

### I — Juntar a explicação à mensagem do operador — *rejeitada porque* o texto somado pode passar do limite do protocolo e contradizer o que o operador escreveu.

---

## Consequências

### Positivas

- O operador aprova sites sem publicar cidades quase vazias.
- A regra continua numa função só (`visibleOfferCondition`), e todas as consultas públicas a herdam.
- Abrir um município é imediato: as ofertas e as fotos já estão na vitrine.

### Negativas / trade-offs

- As fotos dos municípios fechados ocupam disco e contam em `PHOTOS_MAX_BYTES`.
- Cada uso de uma lista em memória passa a custar uma consulta curta ao banco, para conferir a revisão.
- O `sitemap.xml` sai com `Cache-Control` de 5 minutos. Um buscador ou um proxy pode usar a cópia anterior por esse tempo.
- O texto do status pode mudar sem o `updated_at` mudar.
- As mensagens ao fim da conexão em `/conectar` continuam gerais e não falam de municípios. A explicação vem no status, depois da primeira leitura.

---

## Substitui e ajusta

Os ADRs aceitos não são reescritos; as regras abaixo passam a valer, e cada ADR ganhou uma nota que aponta para este.

| ADR | O que muda |
| --- | --- |
| [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) | Item 3: permissão `cities:manage`, do admin e do operator. Item 6: ações `city.*` e `publication.*` |
| [ADR-004](adr-004-urls-canonica-e-indexacao.md) | Itens 2 e 4: no modo `released`, o município não liberado conta como município sem oferta visível |
| [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) | Item 7: o texto padrão da conexão aprovada explica as ofertas escondidas pelo município |

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#131](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/131) | Banco, regra de visibilidade, funções de domínio, caches, status e modelos |
| [#132](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/132) | Tela do painel, contagens por município e destaque pelo limite |
| [#128](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/128) | API de leitura, com o estado de cada município e o limite |

---

## Riscos

- **Vitrine vazia por engano**, ao mudar para `released` sem liberar nenhum município. A tela da #132 avisa antes de confirmar, a auditoria mostra quem mudou, e voltar ao modo `all` desfaz na hora.
- **Abrir e fechar o mesmo município muitas vezes** faz os buscadores visitarem menos as páginas dele. O limite de referência ajuda a abrir só quando há ofertas para ficar.
