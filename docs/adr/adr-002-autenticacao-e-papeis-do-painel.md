# ADR-002 — Autenticação e papéis do painel

- **Status:** Aceito
- **Data:** 2026-12-09
- **Deciders:** angelojrp (dono do produto)
- **Escopo:** backend
- **Relacionado:** [ADR-001](adr-001-hospedagem-e-stack.md) (itens 5 e 10), issue [#15](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/15), issues [#4](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/4) e [#11](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/11). O modo OIDC opcional está no [ADR-007](adr-007-autenticacao-local-ou-oidc.md). As permissões `sites:*` e as ações auditadas dos sites foram revistas pelo [ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md). O [ADR-012](adr-012-termo-de-adesao-no-painel.md) acrescenta ao item 3 a permissão `terms:manage`, só do admin, e ao item 6 as ações do termo de adesão. O [ADR-013](adr-013-publicacao-por-municipio.md) acrescenta a permissão `cities:manage`, dos dois papéis, e as ações da publicação por município. O [ADR-014](adr-014-api-de-leitura.md) acrescenta a permissão `api_keys:manage`, só do admin, e as ações das chaves da API. O [ADR-017](adr-017-adaptadores-de-outros-formatos.md) acrescenta a permissão `sites:adapters`, só do admin, e as ações do cadastro de adaptadores.

---

## Contexto

O painel da vitrine é onde se moderam os sites conectados (#4, #34). [Nota do ADR-008: os sites se conectam pelo protocolo de marketplace v1, sem cadastro de chaves pelo operador.] O ADR-001 trata da cifragem dessas chaves, mas não diz quem entra no painel nem como. A única pista é o item 10: "hash de senha" com o `node:crypto`.

As forças em jogo:

- **Impacto de uma invasão.** Quem entra no painel pode aprovar um site falso e publicar ofertas de golpe no portal da cidade, ou encerrar e remover sites legítimos. As chaves nunca voltam à tela (ADR-001, item 5), mas a vitrine continua lendo com elas.
- **Sem e-mail.** A vitrine não envia e-mail e não tem SMTP. Convite, recuperação de senha e "link mágico" por e-mail não estão disponíveis.
- **Mais de uma pessoa.** Uma agência costuma ter quem cuida do dia a dia (moderar as conexões, acompanhar leituras com falha) e quem responde pela vitrine. Remover um site apaga as ofertas e os marcadores dele (ADR-003), e isso não deveria estar ao alcance de todos.
- **Papéis futuros.** Acrescentar papéis a um painel que só confere "está logado?" exige rever todas as rotas, e a rota esquecida vira escalada de privilégio.
- **Poucas dependências** (ADR-001, item 10) e **revisão de segurança simples**.

---

## Decisão

### 1. Senha e segundo fator obrigatório

- **Senha** com hash **scrypt** do `node:crypto` (sal aleatório de 16 bytes, parâmetros gravados junto com o hash, no formato `scrypt$<N>$<r>$<p>$<sal>$<hash>`, para permitir reforçá-los no futuro). Mínimo de 12 caracteres, máximo de 128. A comparação usa `timingSafeEqual`.
- **TOTP obrigatório** (RFC 6238: SHA-1, 6 dígitos, passo de 30 s, tolerância de um passo para cada lado), implementado com o `node:crypto`, sem biblioteca. Um código já usado não vale de novo: a conta guarda o último passo aceito.
- O segredo do TOTP (20 bytes) é **cifrado em repouso** com a chave mestra da vitrine, no mesmo formato `v1` do ADR-001 (item 5), com o identificador da conta como dado autenticado adicional. O comando `reencrypt-keys` também recifra esses segredos.
- O cadastro do TOTP mostra o segredo em base32 e um QR code em SVG gerado no servidor. O gerador de QR é escolhido na #4, em JavaScript puro e sem dependências transitivas, com justificativa no PR, como pede o ADR-001.
- A entrada tem duas etapas, senha e depois código. A mensagem de erro não diz qual dos dados falhou nem se a conta existe.

### 2. Sessão

- A sessão é um token aleatório de 32 bytes num cookie `HttpOnly`, `Secure`, `SameSite=Strict` e `Path=/`, com o prefixo `__Host-`. O banco guarda só o hash SHA-256 do token.
- Expira depois de **1 hora sem uso** ou **12 horas** desde a entrada, o que vier primeiro. Entrar cria uma sessão nova. Sair, trocar a senha, ter o acesso redefinido, ser bloqueado ou mudar de papel encerra as sessões da conta.
- Em desenvolvimento sem HTTPS, e só fora de produção, o cookie perde o `Secure` e o prefixo.

### 3. Papéis e permissões

Dois papéis iniciais. O identificador fica em inglês no código e no banco, e o rótulo em português na tela.

| Permissão | O que libera | `operator` (Operador) | `admin` (Administrador) |
| --- | --- | --- | --- |
| `sites:read` | Ver a lista de sites, o estado, as leituras e os erros | ✓ | ✓ |
| `sites:approve` | Aprovar e recusar uma conexão pendente | ✓ | ✓ |
| `sites:suspend` | Suspender e reativar | ✓ | ✓ |
| `sites:read_now` | Pedir leitura imediata | ✓ | ✓ |
| `sites:end` | Encerrar a conexão, com revogação da chave na instalação | ✓ | ✓ |
| `sites:delete` | Remover o registro de uma conexão já recusada ou encerrada, com as ofertas e os marcadores (ADR-003) | | ✓ |
| `accounts:manage` | Criar e bloquear contas, mudar o papel e redefinir o acesso | | ✓ |
| `audit:read` | Ver o registro de auditoria | | ✓ |

- O **mapa de papel para permissões fica no código**, num único módulo, e não no banco. Um papel ou uma permissão nova é uma mudança revisada em PR.
- **Toda rota do painel declara a permissão** que exige. Um hook confere a permissão antes do handler e **nega por padrão** a rota do painel que não declarar nenhuma. Um teste percorre as rotas registradas e falha se alguma rota do painel ficar sem declaração. A tela esconde o que o papel não pode fazer, mas quem decide é o servidor.
- O papel é **lido do banco a cada requisição**, junto com a sessão. Não fica no cookie nem em cache, então rebaixar ou bloquear uma conta vale na hora.
- A coluna `role` tem uma restrição `CHECK` com os papéis válidos.

### 4. Contas: criação, ativação e recuperação

- O **admin cria a conta no painel**, com o nome de usuário e o papel. O painel gera um **link de ativação de uso único, válido por 24 horas**, que o admin entrega em mãos (o projeto não envia e-mail). Pelo link, a pessoa define a senha e cadastra o TOTP. O banco guarda só o hash do token do link.
- **Redefinir o acesso** (senha esquecida, celular perdido) gera um novo link de ativação para a conta, apaga a senha e o TOTP anteriores e encerra as sessões. O admin também **bloqueia** e desbloqueia contas e **muda o papel** delas.
- **O último admin ativo não pode ser bloqueado nem rebaixado.** Um admin não muda o próprio papel nem bloqueia a si mesmo.
- O nome de usuário é só um identificador de acesso: não precisa ser e-mail e não recebe mensagens.
- **CLI**, para quem tem acesso ao servidor:
  - `node dist/cli.js create-admin <usuario>` cria um admin e imprime o link de ativação. É assim que a instalação cria a primeira conta.
  - `node dist/cli.js reset-access <usuario>` redefine o acesso de qualquer conta, desbloqueia a conta e imprime um link novo. É a recuperação quando nenhum admin consegue entrar.
  - As duas ações entram na auditoria com o ator `cli`.

### 5. Proteção contra força bruta

- **Limite por IP** nas rotas de entrada e de ativação, com `@fastify/rate-limit` em memória: 10 tentativas a cada 15 minutos. Uma única instância `web` (ADR-001, item 9) torna o armazenamento em memória suficiente. O IP do visitante vem do cabeçalho do proxy só quando `TRUST_PROXY` estiver configurado.
- **Espera crescente por conta:** depois de 5 falhas seguidas (senha ou código), a conta só aceita nova tentativa depois de 1 minuto, e a espera dobra a cada falha, até 1 hora. Isso não bloqueia a conta de vez, para que um atacante não consiga trancar o admin do lado de fora. Uma entrada bem-sucedida zera o contador.
- As falhas e as entradas bem-sucedidas vão para a auditoria.

### 6. Auditoria

- A tabela `audit_log` registra: entrada e falha de entrada, saída, criação, ativação, bloqueio, mudança de papel e redefinição de contas, e, nos sites, conexão e reconexão, aprovação, recusa, suspensão, reativação, encerramento, revogação, leitura imediata e remoção ([ADR-008](adr-008-conexao-dos-sites-pelo-protocolo-de-marketplace.md), item 8).
- Cada registro tem o momento, o ator (conta, `cli` ou `system`, para o que acontece sem conta, como a conexão feita pelo corretor, e sem IP), a ação, o tipo e o id do alvo, o IP de quem agiu e detalhes em `jsonb`. **Nunca** guarda segredo: nem senha, nem código, nem chave do feed (no máximo o final, como na tela), nem token.
- Só quem tem `audit:read` vê. A retenção padrão é de 365 dias (`AUDIT_RETENTION_DAYS`), e a limpeza roda no worker (ADR-003).

### 7. CSRF

- Todo envio do painel (`POST`) confere o cabeçalho `Origin` contra `PUBLIC_URL` e um token de formulário. O token é um HMAC-SHA256 do id da sessão, com chave derivada da chave mestra ativa por HKDF (`info` = `vitrine/csrf/v1`). Não há dependência nova.
- O painel não muda estado em `GET`.

---

## Alternativas consideradas

### A — Só senha, sem segundo fator — *rejeitada porque* uma senha vazada ou reaproveitada basta para publicar ofertas de golpe no portal. O TOTP custa pouco: não tem dependência e não precisa de e-mail.

### B — Passkey (WebAuthn), como no Imobiliária Aberta — *rejeitada porque* exige biblioteca nova (`@simplewebauthn/server`), HTTPS também no desenvolvimento e um caminho de recuperação mais complexo. O Imobiliária Aberta usa o e-mail como recuperação, e a vitrine não envia e-mail. Pode ser acrescentada depois como fator alternativo, em novo ADR.

### C — Contas só pelo CLI, todas com o mesmo papel — *rejeitada porque* obriga o admin a ter acesso ao servidor para cada pessoa nova e deixa a remoção de sites ao alcance de todos. Criar papéis depois exigiria rever todas as rotas.

### D — Papéis e permissões editáveis no banco — *rejeitada porque* é desproporcional para dois papéis e tira a matriz de acesso da revisão de código. O mapa no código basta, e um papel novo vira um ADR.

### E — Bloqueio definitivo da conta depois de N falhas — *rejeitada porque* permite trancar o admin do lado de fora só errando a senha dele. A espera crescente por conta, somada ao limite por IP, protege sem esse efeito.

### F — Autenticação delegada (OIDC, "Entrar com Google") como único modo — *rejeitada porque* exige cadastrar a vitrine num provedor externo a cada instalação e foge do público típico, que opera servidores comuns. O [ADR-007](adr-007-autenticacao-local-ou-oidc.md) a acrescenta como **modo opcional** (`AUTH_MODE=oidc`), escolhido na instalação. O modo local deste ADR continua sendo o padrão.

---

## Consequências

### Positivas

- Dois fatores sem e-mail e sem dependência nova de autenticação, além do gerador de QR.
- A remoção de sites e a gestão de contas ficam com o admin. O operador cuida do dia a dia.
- Um papel novo é uma entrada no mapa de permissões, mais testes, sem migração e sem revisar rotas.
- A rota esquecida é negada por padrão e reprovada pelo teste.
- A auditoria permite investigar quem cadastrou ou removeu um site.

### Negativas / trade-offs

- O link de ativação é entregue fora da vitrine. Quem o recebe e não o usa em 24 horas precisa de outro.
- Perder o celular do TOTP exige um admin, ou o CLI quando é o único admin.
- O limite por IP fica em memória: reiniciar o `web` zera os contadores. A espera por conta fica no banco e sobrevive.
- O IP de quem age no painel é dado pessoal. Ele fica na auditoria por até 365 dias e entra na política de privacidade (#10).

---

## Plano de execução

| Issue | O que segue deste ADR |
| --- | --- |
| [#4](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/4) | Contas, papéis, entrada com senha e TOTP, sessões, ativação por link, tela de contas, auditoria, CSRF, limite de tentativas e os comandos `create-admin` e `reset-access`. Testes de autorização por papel e o teste que percorre as rotas. |
| [#10](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/10) | A política de privacidade menciona a auditoria do painel (IP e ações de quem opera) e a retenção dela. |
| [#11](https://github.com/angelojrp/vitrine-imobiliaria-aberta/issues/11) | O guia cobre a criação do primeiro admin, a entrega do link de ativação e a recuperação pelo CLI. |

---

## Riscos

- **Implementação própria do TOTP.** É pequena, mas sensível. Os testes usam os vetores do apêndice B da RFC 6238 e cobrem a recusa de código repetido.
- **Link de ativação vazado** dentro do prazo. Ele é de uso único, vale 24 horas, não aparece em log (a rota é redigida) e a página usa `Referrer-Policy: same-origin` (o link não vai no `Referer` a outros sites, e o envio à própria vitrine leva o `Origin` correto; com `no-referrer` o navegador mandaria `Origin: null` e o guard recusaria a ativação). Quem ativa precisa cadastrar o TOTP, e a ativação entra na auditoria.
- **Painel exposto na internet.** Quem quiser pode restringir `/painel` por IP no proxy reverso. O guia de operação (#11) mostra como.
