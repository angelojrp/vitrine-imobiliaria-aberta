# ADR-011 — Cópia local das fotos das ofertas

- **Status:** Aceito
- **Data:** 2026-12-13
- **Deciders:** angelojrp (dono do produto), nas decisões do épico [#77](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/77) (só as versões reduzidas, baixadas prontas do site, sem endereço de reserva, a foto sai com a oferta), na foto sem versão reduzida (item 2) e na versão mínima (item 3). As demais escolhas (larguras, limites, critério de publicação, tentativas, tabela, rota e conferência dos arquivos) foram propostas pelo agente na issue [#78](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/78) e ficam para confirmação na revisão do PR
- **Escopo:** transversal
- **Relacionado:** [ADR-001](adr-001-hospedagem-e-stack.md) (itens 1, 6, 8 e 9), [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md), [ADR-006](adr-006-contrato-do-tema.md), [ADR-009](adr-009-leitura-pelo-feed-v2.md), [ADR-010](adr-010-sites-locais-por-http.md), issues [#79](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/79), [#80](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/80), [#81](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/81), [#118](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/118) e [#119](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/119). Da Imobiliária Aberta v0.11.0: [fotos e versões reduzidas](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.11.0/docs/api/README.md#fotos-e-versões-reduzidas) e [OpenAPI do feed 2.1](https://github.com/angelojrp/imobiliaria-aberta/blob/v0.11.0/docs/api/marketplace-feed-v2.openapi.json). O [ADR-017](adr-017-adaptadores-de-outros-formatos.md) ajusta o item 4: as fotos de um adaptador podem vir da origem dele

---

## Contexto

Pelo ADR-001 (item 8), o navegador do visitante carrega as fotos direto do site do corretor. Isso tem dois custos:

- **Disponibilidade.** Uma instabilidade no site do corretor, comum em hospedagem compartilhada, aparece na vitrine.
- **Desempenho.** O feed só trazia a foto original. Uma busca com 24 cartões baixava cerca de 6 MB.

O feed 2.1 (Imobiliária Aberta v0.11.0) passou a informar, em `photos[].variants`, o endereço das versões reduzidas pela largura, em JPEG: 160, 480, 800, 1200 e 1600 px, só as menores que a original. O contrato traz quatro avisos que pesam aqui:

- `variants` é opcional. Falta, por exemplo, numa foto acima de 25 megapixels.
- As dimensões são as **esperadas**: se a geração falhar, o endereço da versão entrega a original.
- O endereço é estável. Foto nova ganha outro endereço e gera o aviso `offers.changed`.
- A versão pode ser gerada no primeiro pedido, uma por vez. A recomendação é baixar no máximo 2 ao mesmo tempo por instalação.

As outras forças em jogo:

- **O disco é pequeno.** A VPS mínima tem 40 GB, divididos com o banco. Se o disco encher, o PostgreSQL para.
- **Arquivo de terceiro.** A vitrine passa a baixar, guardar e servir na própria origem um arquivo que outro servidor escolheu.
- **Banco e disco não gravam na mesma transação.** Uma queda no meio pode deixar arquivo sem registro ou registro sem arquivo.
- **Qualquer site pode se conectar** e ficar `pending` até a moderação.

### Tamanho medido

Medido em 64 fotos de 1600 × 1067 px, convertidas em JPEG com a qualidade 80, a mesma da Imobiliária Aberta:

| Largura | Média | Maior |
| --- | --- | --- |
| 480 px | 28 KB | 54 KB |
| 800 px | 69 KB | 139 KB |
| 1200 px | 138 KB | 272 KB |
| 1600 px | 219 KB | 425 KB |

A versão de 1600 px medida no ambiente de teste do épico foi cerca de 20% maior (265 KB). As contas abaixo já incluem essa folga.

---

## Decisão

A vitrine guarda a **própria cópia das versões reduzidas** das fotos, baixada pelo worker, e o `web` a serve. Nenhuma página pública aponta para a foto no site do corretor. Isso **substitui o item 8 do ADR-001**.

### 1. O que se guarda

| Foto | Larguras | Uso |
| --- | --- | --- |
| Principal (a primeira da galeria com versão reduzida) | 480, 800 e 1200 px | Cartão, destaque da galeria e `og:image` |
| Demais | 480 e 800 px | Galeria e faixa do celular |

- **Escolha da versão.** Para cada largura da tabela, vale a menor versão do feed com pelo menos essa largura, até 1600 px. Sem nenhuma, vale a maior abaixo dela. Versão repetida é guardada uma vez só. Assim um software com outras larguras também funciona.
- **Até 20 fotos por oferta** (`PHOTOS_MAX_PER_OFFER`, de 1 a 50), na ordem da galeria. É o máximo que a Imobiliária Aberta aceita por imóvel.
- **Até 20 GB no total** (`PHOTOS_MAX_BYTES`). Uma oferta com 10 fotos ocupa cerca de 1,3 MB, e uma com 20, cerca de 2,5 MB: 20 GB guardam de 8 mil a 15 mil ofertas.
- **No limite, a vitrine para de copiar.** O mesmo vale com menos de 2 GB livres no disco. O que está no ar continua; as ofertas novas com foto esperam. O painel avisa a partir de 80% do limite.
- **Disco:** o mínimo de 40 GB continua. A referência para vitrines grandes passa de 80 GB para **120 GB**, porque 50 mil ofertas com 10 fotos ocupam cerca de 65 GB.

### 2. Foto sem versão reduzida

A foto sem `variants`, ou com a lista vazia, é **ignorada**: não é copiada nem mostrada. A oferta aparece com as outras fotos, ou com o estado "sem foto" se não sobrar nenhuma. O painel mostra quantas fotos do site ficaram de fora. Uma versão com endereço inválido é descartada sozinha, sem recusar a foto nem a oferta.

### 3. Versão mínima

A vitrine passa a pedir a **Imobiliária Aberta v0.11.0 ou superior** (feed 2.1). Um site com o feed 2.0 **continua sendo lido**: as fotos dele caem na regra do item 2, e o painel avisa que o site precisa atualizar. O `/conectar` não distingue a v0.10.0, porque os metadados dela são iguais. Os textos de `/conectar` e das recusas passam a citar a v0.11.0.

### 4. Download

- **Só conexões `approved`.** Um site `pending` ou `suspended` não tem fotos baixadas. Ao aprovar, a cópia começa.
- **Fila própria no worker**, fora do ciclo e separada da fila do feed. Um worker por site de cada vez, com uma concessão própria, e **2 downloads simultâneos por site**. Até 4 sites ao mesmo tempo por worker. As fotos são pedidas oferta por oferta, para as primeiras aparecerem logo.
- **Cliente seguro** (`safe-fetch`) em todo download, com as regras do ADR-001 (item 6) e do ADR-010. **A chave do feed nunca vai num pedido de foto.**
- **Conferência do arquivo.** Até 2 MB e 30 segundos. Só é aceito JPEG, reconhecido pelo conteúdo e não só pelo cabeçalho, com a largura informada no feed e a altura com até 1 px de diferença. Isso recusa a original entregue no lugar da versão reduzida. A vitrine não decodifica nem altera a imagem.
- **Gravação.** Arquivo temporário e `rename`. Depois, uma transação confere se a conexão continua `approved`, se a oferta está ativa e se a foto ainda é dela. Se não, o arquivo é apagado.

**Falha e nova tentativa:**

| Falha | O que espera |
| --- | --- |
| Da foto: `404`, tipo, tamanho ou dimensões erradas, redirecionamento, endereço recusado | Só a foto: 1, 5 e 15 minutos |
| Do site: rede, prazo, `429`, `5xx` | Todas as fotos do site: 1 minuto, dobrando até 1 hora, ou o `Retry-After`, se for maior. A tentativa seguinte começa por outra foto |

Toda falha conta uma tentativa da foto. Na quarta, a vitrine **desiste** dela por ora e registra o aviso. A foto que desistiu volta à fila sempre que uma leitura completa do site termina bem: é o sinal de que ele está no ar. Numa oferta que ainda não estreou, ela espera o desfecho das outras fotos, para a estreia não ser adiada sem fim.

### 5. Quando a oferta aparece

A regra única de visibilidade ganha a condição `offers.photos_ready_at` preenchida. A coluna é mantida assim:

| Situação | Oferta |
| --- | --- |
| Sem foto no feed, ou nenhuma com versão reduzida | Pronta na gravação |
| Estreia | Pronta quando **todas** as fotos têm desfecho (copiada ou desistência) e **ao menos uma** foi copiada |
| Todas desistiram | Fica oculta, com aviso no painel, até uma ser copiada |
| Já publicada, e muda o preço ou o texto | Continua no ar. Nada é baixado de novo |
| Já publicada, e ganha foto | Continua no ar. A foto nova entra quando for copiada |
| Já publicada, e perde foto | A foto sai na hora. As outras ficam |
| Já publicada, e troca todas as fotos | Fica oculta até a primeira nova ser copiada |
| Marcador que volta ao feed | Como na estreia |

- **A identidade da foto é o endereço dela no feed** (`url`). Mudar a posição não baixa de novo. A foto que vira principal continua no ar enquanto a versão de 1200 px é baixada.
- Uma foto quebrada atrasa a estreia em cerca de 20 minutos, não para sempre.

### 6. Foto alterada no site

O épico deixou este ponto para quando o feed v2 estivesse pronto. O contrato 2.1 o resolve: **foto nova tem endereço novo**. A vitrine trata o endereço novo como outra foto e não revisita um endereço já copiado. Um software que troque a foto **sem** trocar o endereço deixaria a cópia antiga no ar. Conferir o conteúdo de um endereço já copiado (por `ETag`, por exemplo) fica para outro ADR, se aparecer esse caso.

### 7. Armazenamento

- **Volume local.** `MEDIA_DIR`, `./media` no Compose: escrita no `worker`, **somente leitura no `web`**. A partir da #119, o worker não inicia sem um diretório em que consiga gravar, com uma mensagem que diz o que falta.
- **Nome não adivinhável.** Cada foto tem um uuid v4 próprio, sem relação com a oferta, o site ou o endereço original. O arquivo é `<uuid>-<largura>.jpg`, em subpastas pelos dois primeiros caracteres.
- **Interface pequena** em `src/photos/`: gravar, abrir, apagar e listar. Só existe a implementação em disco. Um armazenamento S3 entraria por ela, com ADR próprio.
- **Tabela `offer_photos`**, com o **estado da cópia**, não os dados da foto: oferta, hash do endereço, posição, situação (`pending`, `copied` ou `failed`), tentativas, código da última falha, larguras e bytes. Os endereços continuam só no `payload`, lidos na hora do download. Isso não contraria a alternativa M do ADR-001, que rejeitou tabelas para os campos do feed.

### 8. Entrega

- **`GET /fotos/<uuid>-<largura>.jpg`** no `web`. O nome é conferido por uma expressão fixa antes de tocar no disco. A rota não consulta o banco.
- **Cabeçalhos:** `Content-Type: image/jpeg` fixo, `nosniff`, a CSP isolada dos estáticos e `Cache-Control: public, max-age=31536000, immutable`. Arquivo inexistente responde `404` com `no-store`.
- **Tema (API 1.5).** Cada foto passa a trazer `variants` (`url`, `width` e `height`) e `srcset`, já pronto. `url`, `width` e `height` continuam e passam a ser os da versão escolhida para 800 px: um tema feito para a 1.4 funciona sem mudança. `photoCount` conta só as fotos que a vitrine mostra.
- **`og:image` e JSON-LD** usam a maior versão local, com endereço absoluto.
- **CSP:** o `img-src` das páginas públicas passa a `'self' data:`, sem `https:`. Os hosts locais do modo local saem também.

### 9. Retirada e limpeza

- **No ritmo do ADR-003.** Na transação que retira a oferta, ou que percebe a foto fora do feed, a linha de `offer_photos` perde o vínculo (`offer_id` nulo), e a foto some das páginas. O worker apaga os arquivos no ciclo seguinte (15 segundos) e depois a linha. A chave estrangeira é `ON DELETE SET NULL`, para a remoção de um site não perder essa fila.
- **Conexão `suspended` ou site parado:** as fotos ficam, como as ofertas.
- **Conferência** entre o disco e a tabela, uma vez por dia e ao iniciar o worker:
  - arquivo sem linha, com mais de 1 hora, é apagado;
  - foto `copied` sem arquivo volta para `pending`, e a oferta que ficou sem nenhuma foto é ocultada até a nova cópia.
- **Backup opcional.** As fotos se refazem a partir dos sites. Depois de restaurar só o banco, a conferência as põe de novo na fila. Quem preferir não esperar inclui `./media` no backup, com o mesmo prazo dos dumps: no máximo 30 dias.

### 10. Registro

- O painel mostra, por site, as fotos copiadas, pendentes, com falha e sem versão reduzida, e o espaço ocupado. No total, mostra o espaço, o limite e a última conferência.
- A falha registra o id da oferta, a posição da foto e o motivo. **Nunca o endereço**, no histórico nem no log.

### 11. Privacidade

O navegador do visitante deixa de acessar o site do corretor para ver as fotos. O site só recebe o acesso de quem clica no link dele. Em troca, a vitrine guarda arquivos do corretor. Os [modelos](../modelos/README.md) de política de privacidade, de termo de adesão e de termos de uso passam a dizer isso. O termo é só um modelo, e a cópia não depende de mudança no termo de cada vitrine, mas quem opera deve revisá-lo e subir a versão se o texto mudar.

---

## Alternativas consideradas

### A — Manter as fotos no site do corretor e usar as versões reduzidas com `srcset` — *rejeitada porque* resolve o peso, mas não a disponibilidade nem o acesso do visitante ao site de terceiros.

### B — Proxy com cache, baixando na primeira visita — *rejeitada porque* a primeira visita ainda depende do site no ar, e a rota pública passaria a fazer chamadas de saída a pedido de qualquer visitante.

### C — Copiar a original e redimensionar na vitrine — *rejeitada porque* exige uma biblioteca de imagem, com processamento de arquivo de terceiros, e repete o trabalho que o site já fez.

### D — Copiar a original quando faltar a versão reduzida — *rejeitada pelo dono do produto*, que manteve a regra de só guardar versões reduzidas.

### E — Publicar a oferta só com a foto principal e completar depois — *rejeitada porque* a galeria apareceria incompleta, com a contagem de fotos mudando, para ganhar poucos segundos por oferta. Copiar oferta por oferta já faz as primeiras aparecerem logo.

### F — Esperar todas as fotos, sem desistir — *rejeitada porque* uma única foto quebrada esconderia o imóvel para sempre.

### G — As três larguras em todas as fotos — *rejeitada porque* mais que dobra o disco (2,8 MB em vez de 1,3 MB numa oferta com 10 fotos), e as miniaturas da galeria não usam a de 1200 px.

### H — Guardar também a de 1600 px — *rejeitada porque* nenhum lugar do tema padrão mostra a foto nesse tamanho. Se entrar uma visualização ampliada, a largura volta à discussão.

### I — Recusar o feed 2.0 — *rejeitada pelo dono do produto*: o corretor só descobriria depois de autorizar a conexão, e as ofertas sem foto ainda servem ao visitante.

### J — Copiar também as fotos dos sites `pending` — *rejeitada porque* qualquer um se conecta: um site malicioso encheria o disco antes de o operador olhar.

### K — A rota `/fotos` conferir a visibilidade no banco — *rejeitada porque* custa uma consulta por imagem e não desfaz o cache do navegador. O nome aleatório e o arquivo apagado na retirada bastam.

### L — Fotos no PostgreSQL — *rejeitada porque* os 20 GB entrariam em todo `pg_dump` e na memória de cache do banco.

### M — S3 ou MinIO já na primeira versão — *rejeitada porque* acrescenta um serviço e credenciais a uma instalação de um servidor só. A interface do item 7 deixa o caminho aberto.

---

## Consequências

### Positivas

- As ofertas publicadas continuam com foto quando o site do corretor cai.
- Uma busca com 24 cartões baixa de 0,8 a 2 MB de fotos, conforme a tela, em vez de 6 MB.
- O IP do visitante não vai mais para o site de cada corretor da lista.
- A CSP fica mais fechada: nenhuma imagem de fora.
- Nenhum serviço novo e nenhuma biblioteca de imagem.

### Negativas / trade-offs

- **Uma oferta nova demora mais para aparecer.** São segundos por oferta quando o site já tem as versões prontas. Num site recém-aprovado, que as gera no primeiro pedido, um catálogo de 100 ofertas pode levar cerca de uma hora (estimativa, sem medição), com as ofertas aparecendo aos poucos.
- **Ao atualizar para esta versão, as ofertas já gravadas somem até a cópia terminar.** Não há vitrine em produção.
- Uma oferta cujas fotos falham todas não aparece, mesmo com o resto em ordem.
- A foto de venda e de aluguel do mesmo imóvel é guardada duas vezes, uma por oferta.
- O disco passa a ser um limite de operação, que o operador precisa acompanhar.
- Um tema que carregue imagem de outro endereço no CSS ou no template deixa de funcionar, pela CSP. Entra nas notas da versão.

---

## Substitui e ajusta

Os ADRs aceitos não são reescritos; as regras abaixo passam a valer, e cada ADR ganhou uma nota que aponta para este.

| ADR | O que muda |
| --- | --- |
| [ADR-001](adr-001-hospedagem-e-stack.md) | **Item 8: substituído.** Item 1: a referência de disco para vitrines grandes passa a 120 GB. Item 9: o volume `./media` sobrevive às atualizações, como o tema |
| [ADR-003](adr-003-retencao-dos-dados-das-ofertas-e-dos-sites.md) | Itens 1 e 2: as fotos copiadas saem com a oferta. Item 3: entram na retenção a foto (enquanto a oferta estiver ativa e a foto no feed) e o arquivo sem registro (até 1 dia) |
| [ADR-009](adr-009-leitura-pelo-feed-v2.md) | Item 1: versão mínima v0.11.0, sem recusar o 2.0. Item 4: a oferta gravada só fica visível com as fotos prontas. Item 6: a concessão única vale para o **feed**; os downloads de fotos não usam a chave e têm a própria concessão |
| [ADR-010](adr-010-sites-locais-por-http.md) | Item 4: o `img-src` deixa de precisar dos hosts locais, porque as fotos vêm da própria vitrine |

---

## Plano de execução

O [blueprint de backend](../../architecture/blueprint/blueprint-backend.yaml) registra as regras como `planned` na seção `photos`; o de [infra](../../architecture/blueprint/blueprint-infra.yaml), em `media_storage`; e o de [tema](../../architecture/blueprint/blueprint-tema.yaml), em `local_photos`. Cada issue as leva para as seções do código que implementar.

| Issue | O que segue deste ADR |
| --- | --- |
| [#118](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/118) | Leitura de `variants`, item 3 (textos), item 7 (tabela, armazenamento, volume e variáveis) |
| [#119](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/119) | Itens 1, 2, 4 e 5. Do item 9, a perda do vínculo e o arquivo apagado no ciclo seguinte. Do item 10, as fotos por site |
| [#80](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/80) | Item 8 |
| [#81](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/81) | Do item 9, a conferência. Do item 10, o espaço ocupado. Orientação de disco e backup no guia de operação |

A #119 e a #80 saem na mesma versão. Entre uma e outra, as páginas ainda mostram as fotos do site do corretor.

---

## Riscos

- **Tamanho real das fotos.** As contas vêm de 64 fotos de demonstração. O painel mostra o espaço ocupado, e o teste de volume ([#18](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/18)) deve conferir o limite padrão.
- **Um site ocupa o disco sozinho.** Não há limite por site. O operador vê o espaço de cada um no painel e pode encerrar a conexão. Com `CONNECTION_APPROVAL=auto`, não há moderação antes da cópia.
- **Foto que precisa sair com urgência.** Suspender o site esconde a oferta, mas quem já tem o endereço da foto ainda a abre. Encerrar a conexão apaga o arquivo. O cache do navegador, ou de uma CDN do operador, pode mantê-la por mais tempo.
- **Worker parado.** A foto retirada some das páginas, mas o arquivo só é apagado quando o worker volta. O painel mostra o estado do worker.
- **Metadados na imagem.** A Imobiliária Aberta remove os metadados da foto, como a localização. Outro software pode não remover, e a vitrine serve o arquivo como veio.
