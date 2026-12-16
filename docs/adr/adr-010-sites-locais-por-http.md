# ADR-010 — Sites locais por http num ambiente de avaliação

- **Status:** Aceito
- **Data:** 2026-12-12
- **Deciders:** angelojrp (dono do produto), na existência da opção, desligada por padrão, e nas travas: só hosts locais, só com `FEED_ALLOW_PRIVATE=true` e sem `PUBLIC_URL` pública (issue [#103](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/103)). A lista exata de hosts, a forma da CSP e o desenho da regra foram propostos pelo agente e ficam para confirmação na revisão do PR
- **Escopo:** backend
- **Relacionado:** [ADR-001](adr-001-hospedagem-e-stack.md) (item 6), [ADR-004](adr-004-urls-canonica-e-indexacao.md) (canônica), [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) (itens 1 e 9), épico [#102](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/102), issue [#104](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/104). O [ADR-011](adr-011-copia-local-das-fotos.md) ajusta o item 4: as fotos vêm da própria vitrine, e a CSP deixa de liberar os hosts locais

---

## Contexto

Quem pensa em montar uma vitrine precisa vê-la com ofertas, na própria máquina, antes de contratar domínio e servidor. `FEED_ALLOW_PRIVATE=true` já liberava os endereços privados com `PUBLIC_URL` em `localhost` ou `.test`, mas a vitrine continuava exigindo `https` no endereço do site, nos metadados, no feed, nas fotos e nos links da oferta. Num ambiente só local, isso obriga a criar certificados próprios, e o navegador bloqueia as fotos servidas com eles.

As forças em jogo:

- **O `https` protege a chave do feed e o corretor.** Em produção, um site por `http` exporia a chave a quem está no caminho. A exceção não pode chegar lá.
- **A regra estava repetida** em cinco arquivos. Abrir a exceção em cada um facilitaria o erro de abrir demais num deles.
- **O navegador também decide.** A CSP das páginas públicas só libera fotos por `https`.

---

## Decisão

### 1. Uma chave só, que já existia

O **modo local** é `FEED_ALLOW_PRIVATE=true`. Ele fica desligado por padrão, e a aplicação (`web`, `worker` e CLI) **não inicia** com ele ligado e uma `PUBLIC_URL` que não seja local. Não há variável nova.

### 2. O que o modo local aceita

| Endereço do site | Modo desligado | Modo local |
| --- | --- | --- |
| `https://` de qualquer host público | aceito | aceito |
| `https://` que resolve para endereço privado | recusado | aceito (como antes) |
| `http://` em `localhost`, `127.0.0.1`, `*.localhost` ou `*.test`, em qualquer porta | recusado | **aceito** |
| `http://` em qualquer outro host, inclusive IP de rede privada e `[::1]` | recusado | recusado |

- São os hosts que `PUBLIC_URL` já aceitava por `http`, menos o `[::1]`: a CSP não tem sintaxe para um IPv6 literal, e o site conectaria com as fotos bloqueadas.
- `.localhost` e `.test` são reservados ([RFC 6761](https://www.rfc-editor.org/rfc/rfc6761)): o DNS público não os resolve.

### 3. Um único ponto de decisão

`src/net/site-url.ts` decide o esquema aceito e é usado pela conexão (`/conectar`, metadados e revogação), pelo cliente seguro, pelo contrato do feed (`url` da oferta e fotos) e pelas páginas (links e fotos).

- O modo é um **parâmetro desligado por padrão**: quem esquecer de passá-lo recusa `http`, em vez de liberá-lo.
- As outras conferências não mudam: origem dos endpoints igual ao `issuer`, domínio da `url` da oferta, sem credenciais, sem redirecionamento, prazos e limites de tamanho.
- O `openid-client` recusa `http` por conta própria. A vitrine só o libera (`allowInsecureRequests`) quando o `issuer` já aceito é `http`, e cada pedido ainda passa pelo cliente seguro.

### 4. CSP

No modo local, o `img-src` das páginas públicas ganha `http://localhost:*`, `http://127.0.0.1:*`, `http://*.localhost:*` e `http://*.test:*`, e nunca o esquema `http:` inteiro. A lista sai do mesmo módulo da regra. O painel e os estáticos mantêm a CSP de sempre.

### 5. Aviso

Com o modo ligado, toda tela do painel com sessão mostra o aviso "Modo local ligado", e os processos registram um aviso no log ao iniciar.

### 6. Ao desligar o modo

Um site local já conectado deixa de ser lido (`not_https`), e as ofertas dele respondem `404`, porque os endereços são conferidos de novo a cada página. Nenhum dado precisa ser migrado.

---

## Alternativas consideradas

### A — Levar a exceção só para a imagem de demonstração, por cima do código — *rejeitada porque* a imagem deixaria de rodar o mesmo código da vitrine, e o ajuste quebraria em silêncio a cada mudança. O dono decidiu manter a opção na vitrine, com as travas.

### B — Uma variável nova, separada de `FEED_ALLOW_PRIVATE` — *rejeitada porque* as duas só fariam sentido juntas, e mais uma variável é mais uma combinação para errar.

### C — Certificados próprios no ambiente local — *rejeitada porque* o navegador bloqueia as fotos até a pessoa instalar a autoridade certificadora, o oposto de avaliar com um comando.

### D — Aceitar `http` em qualquer endereço privado — *rejeitada porque* a CSP só libera um IP literal se for `127.0.0.1`, e um site em outra máquina da rede já é caso para `https`.

### E — Liberar `http:` inteiro na CSP do modo local — *rejeitada porque* a lista curta basta, e a CSP continua como segunda barreira se um endereço errado passar.

---

## Consequências

### Positivas

- Um site em `http://localhost:<porta>` conecta, é lido e aparece com fotos e links, sem certificado.
- A regra do esquema, antes repetida, fica num arquivo só, com teste da recusa em cada ponto que a usa.

### Negativas / trade-offs

- O código de produção passa a conter um caminho que aceita `http`. As travas são a recusa na inicialização, o parâmetro desligado por padrão e os testes.
- Um site num contêiner só conecta por um nome que a vitrine e o navegador resolvam da mesma forma: `localhost` na mesma rede, ou um nome `.localhost` ou `.test`.

---

## Substitui e ajusta

| ADR | O que muda |
| --- | --- |
| [ADR-001](adr-001-hospedagem-e-stack.md) | Item 6: no modo local, o cliente seguro também aceita `http` de um host local |
| [ADR-004](adr-004-urls-canonica-e-indexacao.md) | Item 1: no modo local, a `url` da oferta pode ser `http` de um host local |
| [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md) | Itens 1 e 9: no modo local, o `issuer` e os endpoints podem ser `http` de um host local |

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#103](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/103) | Tudo o que está acima |
| [#104](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/104) | A imagem de demonstração liga o modo local e conecta três sites por `http` |

---

## Riscos

- **Vitrine publicada com `PUBLIC_URL` local.** Alguém pode expor na internet uma vitrine configurada como `http://localhost`. A aplicação não tem como perceber, mas o painel recusa todo `POST` vindo de outra origem, inclusive a entrada, e mostra o aviso.
- **Ponto novo que confira endereços por conta própria.** O handbook de backend manda usar `src/net/site-url.ts`, e o checklist de segurança cobra o teste da recusa.
