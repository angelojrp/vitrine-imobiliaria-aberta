# ADR-012 — Termo de adesão editado e publicado no painel

- **Status:** Aceito
- **Data:** 2026-12-13
- **Deciders:** angelojrp (dono do produto), em editar e publicar o termo pelo painel, com permissão de admin, versões, histórico e auditoria (issue [#82](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/82)). O formato da versão, o Markdown restrito, o bloqueio dos campos por preencher, a precedência sobre o tema e o destino dos outros textos legais foram propostos pelo agente e ficam para confirmação na revisão do PR
- **Escopo:** transversal
- **Relacionado:** [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) (permissões e auditoria), [ADR-006](adr-006-contrato-do-tema.md) (item 2), [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) (item 2), épico [#28](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/28)

---

## Contexto

O corretor aceita um termo de adesão em `/conectar` antes de autorizar a conexão. O texto vinha do tema, e a versão, de `legal.adhesionTermsVersion` no `theme.json`. Para mudar uma vírgula, o operador precisava editar arquivos no servidor, reiniciar o `web` e lembrar de subir a versão.

As forças em jogo:

- **Quem responde pelo termo nem sempre mexe no servidor.** O texto é um documento jurídico da operação, não aparência.
- **O aceite precisa de prova.** A conexão guardava só o nome da versão. Se o operador trocasse o texto sem subir a versão, ou apagasse o arquivo antigo, ninguém saberia mais o que o corretor aceitou.
- **Duas regras diziam o contrário:** os textos legais ficam no tema (ADR-006), e o painel cuida só de sites e contas, sem configuração no banco (handbook de backend).
- **O texto aparece na origem do painel.** Aceitar HTML digitado abriria caminho para script na mesma origem da sessão do operador.
- **O modelo do projeto não é um termo pronto.** Ele tem campos a preencher e pede a revisão de um profissional habilitado.

---

## Decisão

### 1. O termo fica no banco

- O termo de adesão passa a ser **conteúdo editado no painel**, guardado no banco. Ele não é configuração: tem autor, data e histórico. A configuração continua fora do banco.
- `adhesion_terms` guarda as **versões publicadas**. Uma versão não é alterada nem apagada.
- `adhesion_term_draft` guarda **um rascunho**, compartilhado pelos admins.

### 2. Quem edita

- A permissão nova **`terms:manage`** cobre editar, revisar e publicar. Só o `admin` a tem.
- Ler o texto de uma versão publicada pede `sites:read`: o `operator` modera os sites e precisa ver o que cada um aceitou.

### 3. Rascunho e publicação

- Salvar o rascunho não muda o termo em vigor.
- Publicar passa por uma **tela de revisão**, com a prévia do texto e a confirmação de que ele foi revisado por um profissional habilitado.
- A publicação é recusada se o texto ainda tiver um campo entre colchetes (`[NOME DA VITRINE]`) ou for igual ao que está em vigor.
- Dois admins não se atropelam: salvar e publicar conferem se o texto é o mesmo que a pessoa abriu. Se mudou, nada é gravado, e o texto digitado volta na tela.

### 4. Versão

- Cada publicação cria uma versão com a **data do dia em Brasília**, como `2026-12-13`. No mesmo dia, vêm `2026-12-13.2`, `2026-12-13.3` e assim por diante.
- A versão nunca repete um valor já aceito por uma conexão, por um pedido em andamento ou usado pelo tema. Assim, um nome de versão aponta para um só texto.
- A versão nova **vale na hora** no `/conectar`. Quem abriu o formulário antes recebe o aviso de que o termo mudou e aceita de novo.
- **Quem já conectou não é afetado:** a conexão continua com a versão que aceitou, até o corretor conectar o site de novo. Um pedido que já saiu para a instalação termina com a versão aceita no início.

### 5. Formato do texto

- **Markdown restrito:** títulos, parágrafos, listas, citação, negrito e links. Os links aceitam só `https:`, `mailto:` e caminhos da própria vitrine.
- **Todo o resto sai escapado**, inclusive HTML. O banco guarda o texto digitado, e a vitrine gera o HTML ao mostrar.
- O limite é de 50 mil caracteres.

### 6. Primeiro uso

Sem rascunho nem versão publicada, o formulário abre com o modelo de [`docs/modelos/termo-de-adesao.md`](../modelos/termo-de-adesao.md) e o aviso de que ele precisa ser revisado. A imagem da vitrine traz uma cópia do arquivo.

### 7. Precedência sobre o tema

- **Com uma versão publicada no painel**, ela vale em `/termo-de-adesao`, no `/conectar` e no rodapé. A URL, a versão e o template do termo no tema são ignorados.
- **Sem nenhuma**, vale o tema, como antes. Quem já usa o tema não precisa mudar nada ao atualizar.
- A página `/termo-de-adesao` do termo publicado usa um template público novo, `adhesion-terms.liquid`, que o tema pode sobrescrever. A API do tema sobe para **1.8**.

### 8. Histórico

- O painel lista as versões, quem publicou, quando e **quantas conexões** têm nela o último aceite. O detalhe de cada site leva ao texto aceito.
- As versões aceitas do tema aparecem só com a contagem: o texto delas nunca esteve no banco.
- A auditoria registra o rascunho salvo e a publicação, sem o texto. Os registros de conexão e de reconexão passam a trazer a versão aceita.
- As versões ficam guardadas sem prazo. Elas não trazem dado pessoal além do que o operador escrever.

### 9. Política de privacidade e termos de uso

Continuam **no tema**. Ninguém os aceita em `/conectar`, então não precisam de versão nem de histórico de aceite. Se a edição deles pelo painel for pedida, o caminho é o mesmo deste ADR, com um ADR próprio. A política continua obrigatória para o `/conectar` funcionar, e a tela do termo avisa quando ela falta.

---

## Alternativas consideradas

### A — Manter o termo no tema e só guardar uma cópia do texto a cada aceite — *rejeitada porque* resolve a prova, mas a edição continua presa ao servidor. Um template Liquid também não é um texto estável: o resultado depende do tema do dia.

### B — O painel gravar no diretório do tema — *rejeitada porque* o tema é um volume somente leitura, e o operador pode versioná-lo fora do servidor.

### C — HTML com uma lista de tags permitidas — *rejeitada porque* exige um sanitizador, mais uma dependência na parte mais sensível. O Markdown restrito cobre o modelo inteiro sem aceitar nenhum HTML.

### D — Texto simples, sem formatação — *rejeitada porque* um termo com nove seções e listas fica ilegível.

### E — Uma biblioteca de Markdown — *rejeitada porque* as bibliotecas aceitam bem mais do que o termo precisa, e parte delas deixa HTML passar por padrão. O subconjunto cabe num arquivo, com testes do escape.

### F — O admin digitar a versão — *rejeitada porque* esquecer de subi-la é justamente o problema de hoje.

### G — Versão numérica em sequência (1, 2, 3) — *rejeitada porque* pode repetir uma versão que veio do tema, e a data diz mais ao corretor.

### H — Pedir novo aceite a quem já está conectado — *adiada.* Exige avisar o corretor e decidir o que acontece com as ofertas de quem não responder. O modelo do termo já prevê o aviso de mudanças por fora da vitrine.

### I — Permitir publicar com campos por preencher, só com aviso — *rejeitada porque* um termo com `[NOME DO OPERADOR]` não identifica a outra parte, e a versão publicada não pode ser corrigida, só substituída.

---

## Consequências

### Positivas

- O admin muda o termo sem acesso ao servidor e sem reiniciar nada.
- O texto de cada versão publicada no painel fica guardado e ligado às conexões que o aceitaram.
- Não há como trocar o texto sem trocar a versão.

### Negativas / trade-offs

- O termo pode existir em dois lugares. Depois da primeira publicação no painel, editar o do tema não tem efeito, e a tela do painel diz qual está em vigor.
- Não há como voltar ao termo do tema pelo painel. Para voltar a um texto anterior, o admin o publica de novo, como versão nova.
- O termo não pode ter texto entre colchetes que não seja link.
- O `/conectar`, o `/termo-de-adesao` e os documentos do protocolo passam a ler o banco a cada pedido. O `web` lê o termo ao iniciar e não inicia sem o banco.
- Depois de uma reconexão, a contagem considera só o último aceite. O anterior fica na auditoria, pelo prazo dela.

---

## Substitui e ajusta

Os ADRs aceitos não são reescritos; as regras abaixo passam a valer, e cada ADR ganhou uma nota que aponta para este.

| ADR | O que muda |
| --- | --- |
| [ADR-002](adr-002-autenticacao-e-papeis-do-painel.md) | Item 3: permissão `terms:manage`, só do admin. Item 6: ações `terms.draft_saved` e `terms.published` |
| [ADR-006](adr-006-contrato-do-tema.md) | Item 2: o termo de adesão publicado no painel vale no lugar do que estiver no tema |
| [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) | Item 2: o termo e a versão aceitos em `/conectar` vêm do painel, quando publicados lá |

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#82](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/82) | Tudo o que está acima |

---

## Riscos

- **Termo publicado sem revisão jurídica.** A vitrine não tem como conferir. Os campos por preencher, a prévia e a confirmação reduzem o engano, e a auditoria diz quem publicou.
- **Escape com falha.** Um erro no renderizador exporia a origem do painel. Os testes cobrem HTML, atributos e esquemas de link perigosos, e a CSP sem script inline é a segunda barreira.
